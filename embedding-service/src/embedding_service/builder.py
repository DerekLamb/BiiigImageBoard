from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import logging
import math
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Sequence

import numpy as np

from embedding_service.config import (
    ConfigError,
    DEFAULT_DTYPE,
    DEFAULT_MODEL_KEY,
    normalize_device,
    normalize_dtype,
    resolve_device,
    resolve_dtype,
)
from embedding_service.models.base import BaseEmbeddingAdapter
from embedding_service.models.embeddinggemma2 import EmbeddingGemma2Adapter
from embedding_service.vectors import encode_fp16_base64

logger = logging.getLogger("embedding_service.builder")

FORMAT_VERSION = 1
SUPPORTED_EXTENSIONS = ("jpg", "jpeg", "png", "webp", "gif")
DEFAULT_BATCH_SIZE = 8
# Sharded (resumable) mode: images per shard, and the on-disk index file that
# records the plan + completed shards. See build_sharded_bundle.
DEFAULT_SHARD_SIZE = 5000
# v2: shards are partitioned by a stable hash of the uploadDate instead of a
# positional range, so adding/removing an image only invalidates the one shard
# that owns it. A live library changes while a multi-day build runs; a positional
# plan used to invalidate every later shard (and the whole build) on a single
# deleted file.
INDEX_FORMAT_VERSION = 2
PARTITION_ALGORITHM = "sha256-mod"
_ENTRY_DIGEST_DOMAIN = b"bib-shard-v2\n"
BUILD_INDEX_FILENAME = "build-index.json"
# The builder is meant to run on the GPU node; override with --device cpu to
# build on this box.
BUILDER_DEFAULT_DEVICE = "cuda"

AdapterFactory = Callable[[str, str, str], BaseEmbeddingAdapter]


@dataclass(frozen=True)
class ImageEntry:
    upload_date: str
    path: Path
    filename: str
    size: int


@dataclass(frozen=True)
class BuildSummary:
    out: Path
    model_key: str
    count: int
    dim: int
    dtype: str
    device: str
    # Sharded mode only: number of shards in the plan and how many were reused.
    shards: int = 0
    skipped: int = 0
    # Images dropped because they could not be read or decoded (unreadable,
    # truncated, or not actually an image). They simply have no vector; the
    # normal incremental job embeds them later (or reports them as failed).
    image_skipped: int = 0
    skipped_report: Path | None = None


@dataclass(frozen=True)
class ShardPlan:
    """One shard of a sharded build.

    Entries are assigned by `uploadDate` hash, so `entries` is the materialised
    shard content and `digest` summarises it (uploadDate/filename/size). A shard
    is reusable exactly when its digest still matches.
    """

    index: int
    file: str
    entries: tuple[ImageEntry, ...]
    count: int
    digest: str


class BuilderError(RuntimeError):
    """A builder run could not produce a valid bundle."""


def parse_extensions(value: str | None) -> tuple[str, ...]:
    if value is None or not value.strip():
        return SUPPORTED_EXTENSIONS
    extensions = [
        cleaned for part in value.split(",") if (cleaned := part.strip().lower().lstrip("."))
    ]
    if not extensions:
        raise BuilderError("--extensions must list at least one extension")
    return tuple(extensions)


def _sort_key(upload_date: str) -> tuple[int, int, str]:
    # uploadDate is the filename stem, a millisecond timestamp string. Sort
    # numerically when it is all digits so two different-width timestamps still
    # order correctly; fall back to lexicographic for anything else.
    if upload_date.isdigit():
        return (0, int(upload_date), "")
    return (1, 0, upload_date)


DUPLICATE_POLICIES = ("error", "skip", "first")

# What to do when one image cannot be read or decoded (truncated, corrupt, or not
# really an image). A multi-hour bulk build should not die on one bad file, so
# "skip" is the default: the file gets no vector, is logged at WARNING, and is
# recorded in a *.skipped.jsonl report next to the bundle.
IMAGE_ERROR_POLICIES = ("skip", "error")


def scan_images(
    images_dir: Path,
    extensions: Sequence[str],
    on_duplicate_stem: str = "error",
) -> list[ImageEntry]:
    if not images_dir.is_dir():
        raise BuilderError(f"--images directory does not exist: {images_dir}")
    if on_duplicate_stem not in DUPLICATE_POLICIES:
        raise BuilderError(
            f"--on-duplicate-stem must be one of {', '.join(DUPLICATE_POLICIES)}"
        )

    allowed = {extension.lower().lstrip(".") for extension in extensions}
    entries: list[ImageEntry] = []
    seen: dict[str, Path] = {}
    duplicates: set[str] = set()
    for path in images_dir.iterdir():
        if not path.is_file():
            continue
        if path.suffix.lower().lstrip(".") not in allowed:
            continue
        upload_date = path.stem
        previous = seen.get(upload_date)
        if previous is not None:
            if on_duplicate_stem == "error":
                raise BuilderError(
                    f"duplicate uploadDate '{upload_date}' from {previous.name} and {path.name}"
                )
            duplicates.add(upload_date)
            logger.warning(
                "duplicate uploadDate '%s' from %s and %s (%s)",
                upload_date,
                previous.name,
                path.name,
                "keeping the first" if on_duplicate_stem == "first" else "skipping both",
            )
            continue
        seen[upload_date] = path
        entries.append(
            ImageEntry(
                upload_date=upload_date,
                path=path,
                filename=path.name,
                size=path.stat().st_size,
            )
        )

    if on_duplicate_stem == "skip" and duplicates:
        entries = [entry for entry in entries if entry.upload_date not in duplicates]
        logger.warning(
            "skipped %d duplicate uploadDate stem(s): no vector will be produced for them",
            len(duplicates),
        )

    entries.sort(key=lambda entry: _sort_key(entry.upload_date))
    return entries


def _default_adapter_factory(model_key: str, device: str, dtype: str) -> BaseEmbeddingAdapter:
    return EmbeddingGemma2Adapter(model_key, device=device, dtype=dtype)


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _manifest(
    adapter: BaseEmbeddingAdapter, dtype: str, device: str, count: int
) -> dict[str, object]:
    # Key order is part of the on-disk format; keep it stable so single-file
    # bundles stay byte-for-byte compatible.
    return {
        "type": "manifest",
        "format_version": FORMAT_VERSION,
        "model_key": adapter.model_key,
        "dim": adapter.dim,
        "dtype": dtype,
        "device": device,
        "model_name": adapter.model_name,
        "model_revision": adapter.model_revision,
        "vis_tokens": adapter.vision_tokens,
        "count": count,
        "created_at": _utcnow(),
    }


def _validate_image_error_policy(on_image_error: str) -> None:
    if on_image_error not in IMAGE_ERROR_POLICIES:
        raise BuilderError(
            f"--on-image-error must be one of {', '.join(IMAGE_ERROR_POLICIES)}"
        )


def _describe_error(error: BaseException) -> str:
    message = str(error).strip().splitlines()[0] if str(error).strip() else ""
    return f"{type(error).__name__}: {message}" if message else type(error).__name__


def _embed_batch(
    adapter: BaseEmbeddingAdapter,
    batch: Sequence[ImageEntry],
    blobs: Sequence[bytes],
    *,
    on_image_error: str,
    skipped: list[tuple[ImageEntry, str]],
) -> list[tuple[ImageEntry, np.ndarray]]:
    """Embed one batch, isolating unreadable/corrupt images.

    A single truncated file must not abort a multi-hour build, so a failing batch
    is retried one image at a time and only the offending entries are dropped (and
    reported). Shape errors from the adapter are bugs, not data problems, and are
    always raised. With `on_image_error == "error"` any failure is raised.
    """
    if not batch:
        return []
    try:
        vectors = np.asarray(adapter.embed_images(list(blobs)), dtype=np.float32)
        if vectors.ndim == 1:
            vectors = vectors.reshape(1, -1)
        if vectors.shape[0] != len(batch):
            raise BuilderError(
                f"adapter returned {vectors.shape[0]} vectors for {len(batch)} images"
            )
        if vectors.shape[1] != adapter.dim:
            raise BuilderError(
                f"adapter returned dim {vectors.shape[1]}, expected {adapter.dim}"
            )
        return list(zip(batch, vectors))
    except BuilderError:
        raise
    except Exception as error:  # noqa: BLE001 - per-image isolation, see docstring
        if on_image_error == "error":
            raise BuilderError(
                f"failed to embed {batch[0].filename}"
                + (f" (+{len(batch) - 1} more in batch)" if len(batch) > 1 else "")
                + f": {_describe_error(error)}"
            ) from error
        if len(batch) == 1:
            entry = batch[0]
            skipped.append((entry, _describe_error(error)))
            logger.warning("skipping %s: %s", entry.filename, _describe_error(error))
            return []
        logger.warning(
            "batch of %d images failed (%s); retrying one image at a time",
            len(batch),
            _describe_error(error),
        )
        successes: list[tuple[ImageEntry, np.ndarray]] = []
        for entry, blob in zip(batch, blobs):
            successes.extend(
                _embed_batch(
                    adapter,
                    [entry],
                    [blob],
                    on_image_error=on_image_error,
                    skipped=skipped,
                )
            )
        return successes


def _write_rows(
    handle,
    *,
    adapter: BaseEmbeddingAdapter,
    entries: Sequence[ImageEntry],
    batch_size: int,
    on_image_error: str = "skip",
    skipped: list[tuple[ImageEntry, str]] | None = None,
    progress: Callable[[int], None] | None = None,
) -> int:
    """Embed `entries` and stream one JSONL row per image into `handle`.

    Only one batch of image bytes and vectors is held at a time, so memory stays
    bounded on large libraries. Entries that cannot be read or decoded are
    appended to `skipped` and left out of the bundle instead of failing the run
    (see `_embed_batch`); `progress` is called with the number of entries
    *processed*, so it still reaches `len(entries)` when files are skipped.
    """
    skipped = skipped if skipped is not None else []
    written = 0
    processed = 0
    for start in range(0, len(entries), batch_size):
        batch = entries[start : start + batch_size]
        readable: list[ImageEntry] = []
        blobs: list[bytes] = []
        for entry in batch:
            try:
                blobs.append(entry.path.read_bytes())
            except OSError as error:
                if on_image_error == "error":
                    raise BuilderError(
                        f"failed to read {entry.filename}: {_describe_error(error)}"
                    ) from error
                skipped.append((entry, f"read failed: {_describe_error(error)}"))
                logger.warning(
                    "skipping %s: read failed: %s", entry.filename, _describe_error(error)
                )
                continue
            readable.append(entry)

        for entry, vector in _embed_batch(
            adapter,
            readable,
            blobs,
            on_image_error=on_image_error,
            skipped=skipped,
        ):
            row = {
                "type": "row",
                "uploadDate": entry.upload_date,
                "filename": entry.filename,
                "size": entry.size,
                "vector": encode_fp16_base64(vector),
            }
            handle.write(json.dumps(row, separators=(",", ":")) + "\n")
            written += 1
        processed += len(batch)
        if progress is not None:
            progress(processed)
    return written


def _resolve_entries(
    images_dir: Path,
    extensions: Sequence[str],
    limit: int | None,
    on_duplicate_stem: str = "error",
) -> list[ImageEntry]:
    entries = scan_images(images_dir, extensions, on_duplicate_stem)
    if limit is not None:
        entries = entries[:limit]
    if not entries:
        raise BuilderError(f"no supported images found in {images_dir}")
    return entries


def _make_adapter(
    model_key: str,
    device: str,
    dtype: str,
    adapter_factory: AdapterFactory | None,
) -> tuple[BaseEmbeddingAdapter, str, str]:
    resolved_device = resolve_device(normalize_device(device))
    resolved_dtype = resolve_dtype(normalize_dtype(dtype))
    factory = adapter_factory or _default_adapter_factory
    adapter = factory(model_key, resolved_device, resolved_dtype)
    return adapter, resolved_dtype, resolved_device


def build_bundle(
    *,
    images_dir: Path,
    out_path: Path,
    model_key: str = DEFAULT_MODEL_KEY,
    device: str = BUILDER_DEFAULT_DEVICE,
    dtype: str = DEFAULT_DTYPE,
    batch_size: int = DEFAULT_BATCH_SIZE,
    limit: int | None = None,
    extensions: Sequence[str] = SUPPORTED_EXTENSIONS,
    on_duplicate_stem: str = "error",
    on_image_error: str = "skip",
    adapter_factory: AdapterFactory | None = None,
) -> BuildSummary:
    """Embed every supported image in `images_dir` into a gzip JSONL bundle at
    `out_path`. One manifest line, then one row per image. Rows are streamed per
    batch so memory stays bounded regardless of library size.
    """
    if batch_size <= 0:
        raise BuilderError("--batch-size must be a positive integer")
    if limit is not None and limit <= 0:
        raise BuilderError("--limit must be a positive integer")
    _validate_image_error_policy(on_image_error)

    entries = _resolve_entries(images_dir, extensions, limit, on_duplicate_stem)
    adapter, resolved_dtype, resolved_device = _make_adapter(
        model_key, device, dtype, adapter_factory
    )

    manifest = _manifest(adapter, resolved_dtype, resolved_device, len(entries))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    logger.info(
        "building bundle for %d images (model_key=%s dim=%d %s on %s) -> %s",
        len(entries),
        adapter.model_key,
        adapter.dim,
        resolved_dtype,
        resolved_device,
        out_path,
    )

    image_skipped: list[tuple[ImageEntry, str]] = []
    with gzip.open(out_path, "wt", encoding="utf-8") as handle:
        handle.write(json.dumps(manifest, separators=(",", ":")) + "\n")
        written = _write_rows(
            handle,
            adapter=adapter,
            entries=entries,
            batch_size=batch_size,
            on_image_error=on_image_error,
            skipped=image_skipped,
            progress=lambda done: logger.info("embedded %d/%d images", done, len(entries)),
        )

    report = _write_skipped_report(out_path.with_name(out_path.name + ".skipped.jsonl"), image_skipped)
    if image_skipped:
        logger.warning(
            "skipped %d unreadable/undecodable images; see %s", len(image_skipped), report
        )
    logger.info("bundle complete: %d rows -> %s", written, out_path)
    return BuildSummary(
        out=out_path,
        model_key=adapter.model_key,
        count=written,
        dim=adapter.dim,
        dtype=resolved_dtype,
        device=resolved_device,
        image_skipped=len(image_skipped),
        skipped_report=report,
    )


def _shard_filename(index: int) -> str:
    return f"bundle-{index:04d}.jsonl.gz"


def _shard_index_for(entry: ImageEntry, shard_count: int) -> int:
    """Stable 0-based shard for an entry (independent of scan order and of other
    files), so unrelated additions/removals never move an image between shards."""
    digest = hashlib.sha256(entry.upload_date.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % shard_count


def _entries_digest(entries: Sequence[ImageEntry]) -> str:
    """Cheap fingerprint of the content of one shard."""
    hasher = hashlib.sha256(_ENTRY_DIGEST_DOMAIN)
    for entry in entries:
        hasher.update(
            f"{entry.upload_date}\t{entry.filename}\t{entry.size}\n".encode("utf-8")
        )
    return hasher.hexdigest()


def _partition_entries(
    entries: Sequence[ImageEntry], shard_count: int
) -> list[tuple[ImageEntry, ...]]:
    buckets: list[list[ImageEntry]] = [[] for _ in range(shard_count)]
    for entry in entries:
        buckets[_shard_index_for(entry, shard_count)].append(entry)
    # Keep rows in a shard in the usual uploadDate order for readable diffs.
    return [tuple(bucket) for bucket in buckets]


def _plan_shards(
    entries: Sequence[ImageEntry], shard_count: int
) -> list[ShardPlan]:
    buckets = _partition_entries(entries, shard_count)
    plan: list[ShardPlan] = []
    for offset, bucket in enumerate(buckets):
        index = offset + 1
        plan.append(
            ShardPlan(
                index=index,
                file=_shard_filename(index),
                entries=bucket,
                count=len(bucket),
                digest=_entries_digest(bucket),
            )
        )
    return plan


def _load_index(index_path: Path) -> dict | None:
    if not index_path.exists():
        return None
    try:
        with index_path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as error:
        logger.warning("ignoring unreadable %s: %s", index_path.name, error)
        return None
    return data if isinstance(data, dict) else None


def _index_identity_matches(
    index: dict,
    *,
    adapter: BaseEmbeddingAdapter,
    dtype: str,
    device: str,
    shard_size: int,
) -> bool:
    """True when an existing index was built with the same model/plan identity.

    The image set itself is deliberately NOT part of this check: shards are
    content-addressed, so a changed library is handled per shard instead of
    invalidating the whole build.
    """
    if index.get("format_version") != INDEX_FORMAT_VERSION:
        return False
    if index.get("partition") != PARTITION_ALGORITHM:
        return False
    if index.get("model_key") != adapter.model_key:
        return False
    if index.get("dim") != adapter.dim:
        return False
    if index.get("dtype") != dtype:
        return False
    if index.get("device") != device:
        return False
    if index.get("shard_size") != shard_size:
        return False
    shard_count = index.get("shard_count")
    return isinstance(shard_count, int) and shard_count > 0


def _atomic_write_json(path: Path, payload: dict) -> None:
    tmp_path = path.with_name(path.name + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as handle:
        json.dump(payload, handle, separators=(",", ":"))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, path)


def _remove_incomplete_shards(out_dir: Path) -> None:
    for path in out_dir.glob("bundle-*.jsonl.gz.tmp"):
        path.unlink(missing_ok=True)
    (out_dir / f"{BUILD_INDEX_FILENAME}.tmp").unlink(missing_ok=True)


def _clear_shards(out_dir: Path) -> None:
    _remove_incomplete_shards(out_dir)
    for path in out_dir.glob("bundle-*.jsonl.gz"):
        path.unlink(missing_ok=True)


def _skipped_report_path(shard_path: Path) -> Path:
    """`bundle-0004.jsonl.gz` -> `bundle-0004.skipped.jsonl`."""
    return shard_path.with_name(shard_path.name.split(".jsonl.gz")[0] + ".skipped.jsonl")


def _write_skipped_report(
    path: Path, skipped: Sequence[tuple[ImageEntry, str]]
) -> Path | None:
    """Record which images produced no vector, atomically. Returns None if empty."""
    if not skipped:
        path.unlink(missing_ok=True)
        return None
    tmp_path = path.with_name(path.name + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as handle:
        for entry, reason in skipped:
            handle.write(
                json.dumps(
                    {
                        "uploadDate": entry.upload_date,
                        "filename": entry.filename,
                        "size": entry.size,
                        "reason": reason,
                    },
                    separators=(",", ":"),
                )
                + "\n"
            )
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, path)
    return path


def _write_shard(
    shard_path: Path,
    *,
    adapter: BaseEmbeddingAdapter,
    entries: Sequence[ImageEntry],
    batch_size: int,
    manifest: dict,
    on_image_error: str = "skip",
    progress: Callable[[int], None] | None = None,
) -> list[tuple[ImageEntry, str]]:
    """Write one shard to `*.tmp`, then atomically rename it into place.

    A present `bundle-*.jsonl.gz` is therefore always a complete shard. Images
    dropped as unreadable/undecodable are returned so the caller can aggregate
    them and write a report next to the shard.
    """
    skipped: list[tuple[ImageEntry, str]] = []
    tmp_path = shard_path.with_name(shard_path.name + ".tmp")
    try:
        with gzip.open(tmp_path, "wt", encoding="utf-8") as handle:
            handle.write(json.dumps(manifest, separators=(",", ":")) + "\n")
            _write_rows(
                handle,
                adapter=adapter,
                entries=entries,
                batch_size=batch_size,
                on_image_error=on_image_error,
                skipped=skipped,
                progress=progress,
            )
        os.replace(tmp_path, shard_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    report = _write_skipped_report(_skipped_report_path(shard_path), skipped)
    if report is not None:
        logger.warning(
            "shard %s: %d images skipped as unreadable/undecodable; see %s",
            shard_path.name,
            len(skipped),
            report,
        )
    return skipped


def _index_payload(
    *,
    adapter: BaseEmbeddingAdapter,
    dtype: str,
    device: str,
    batch_size: int,
    shard_size: int,
    shard_count: int,
    total: int,
    created_at: str,
    shards: Sequence[dict],
) -> dict:
    return {
        "format_version": INDEX_FORMAT_VERSION,
        "partition": PARTITION_ALGORITHM,
        "shard_count": shard_count,
        "model_key": adapter.model_key,
        "dim": adapter.dim,
        "dtype": dtype,
        "device": device,
        "vis_tokens": adapter.vision_tokens,
        "batch_size": batch_size,
        "shard_size": shard_size,
        "total": total,
        "created_at": created_at,
        "updated_at": _utcnow(),
        "shards": list(shards),
    }


def build_sharded_bundle(
    *,
    out_dir: Path,
    images_dir: Path,
    model_key: str = DEFAULT_MODEL_KEY,
    device: str = BUILDER_DEFAULT_DEVICE,
    dtype: str = DEFAULT_DTYPE,
    batch_size: int = DEFAULT_BATCH_SIZE,
    shard_size: int = DEFAULT_SHARD_SIZE,
    limit: int | None = None,
    extensions: Sequence[str] = SUPPORTED_EXTENSIONS,
    on_duplicate_stem: str = "error",
    on_image_error: str = "skip",
    fresh: bool = False,
    adapter_factory: AdapterFactory | None = None,
) -> BuildSummary:
    """Build a resumable, sharded bundle directory.

    Writes `build-index.json` plus `bundle-0001.jsonl.gz`, `bundle-0002.jsonl.gz`,
    ... Each shard is itself a normal bundle (manifest line + rows), so shards are
    independently importable.

    On start the image directory is scanned as usual. If `build-index.json`
    describes exactly the same model identity and ordered image set, the shard
    plan is reused and every shard whose file already exists is skipped, so a run
    interrupted after 5 h (or a dropped mount) resumes where it stopped. A
    changed identity or image set - or `fresh=True` - rebuilds from scratch.
    Shards are written to `*.tmp` and atomically renamed, and the index is
    rewritten atomically after every shard, so a present shard is always complete.
    """
    if batch_size <= 0:
        raise BuilderError("--batch-size must be a positive integer")
    if shard_size <= 0:
        raise BuilderError("--shard-size must be a positive integer")
    if limit is not None and limit <= 0:
        raise BuilderError("--limit must be a positive integer")
    _validate_image_error_policy(on_image_error)

    entries = _resolve_entries(images_dir, extensions, limit, on_duplicate_stem)
    adapter, resolved_dtype, resolved_device = _make_adapter(
        model_key, device, dtype, adapter_factory
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    index_path = out_dir / BUILD_INDEX_FILENAME

    existing = None if fresh else _load_index(index_path)
    identity_ok = existing is not None and _index_identity_matches(
        existing,
        adapter=adapter,
        dtype=resolved_dtype,
        device=resolved_device,
        shard_size=shard_size,
    )

    # Keep the shard count stable across runs so a changed library does not
    # reshuffle every image; only a different model/plan identity starts over.
    if identity_ok and isinstance(existing.get("shard_count"), int):
        shard_count = int(existing["shard_count"])
    else:
        shard_count = max(1, math.ceil(len(entries) / shard_size)) if entries else 1

    plan = _plan_shards(entries, shard_count)

    existing_shards = {
        record.get("index"): record
        for record in (existing or {}).get("shards", [])
        if isinstance(record, dict)
    }

    if existing is not None and not identity_ok and not fresh:
        # Rebuilding would destroy finished work. Refuse unless there is nothing
        # to lose, so a misconfiguration can never silently throw away hours.
        present = sorted(out_dir.glob("bundle-*.jsonl.gz"))
        if present:
            raise BuilderError(
                f"{BUILD_INDEX_FILENAME} in {out_dir} was built with a different "
                "model/plan identity and cannot be resumed; re-run with --fresh "
                "to discard the existing shards and rebuild"
            )
        logger.warning(
            "%s does not match the current build identity; starting a new build",
            BUILD_INDEX_FILENAME,
        )

    if fresh:
        _clear_shards(out_dir)
    else:
        _remove_incomplete_shards(out_dir)

    created_at = _utcnow()
    if (
        identity_ok
        and existing is not None
        and isinstance(existing.get("created_at"), str)
    ):
        created_at = existing["created_at"]

    shard_records = [
        {
            "index": shard.index,
            "file": shard.file,
            "count": shard.count,
            "digest": shard.digest,
        }
        for shard in plan
    ]
    index_payload = _index_payload(
        adapter=adapter,
        dtype=resolved_dtype,
        device=resolved_device,
        batch_size=batch_size,
        shard_size=shard_size,
        shard_count=shard_count,
        total=len(entries),
        created_at=created_at,
        shards=shard_records,
    )

    total = len(entries)
    skipped = 0
    written_images = 0
    completed = 0
    image_skipped = 0
    started = time.monotonic()
    logger.info(
        "building %d shards (%d images, shard_size=%d, model_key=%s dim=%d %s on %s) -> %s",
        len(plan),
        total,
        shard_size,
        adapter.model_key,
        adapter.dim,
        resolved_dtype,
        resolved_device,
        out_dir,
    )

    for shard in plan:
        shard_path = out_dir / shard.file
        recorded = existing_shards.get(shard.index)
        reusable = (
            identity_ok
            and shard_path.exists()
            and isinstance(recorded, dict)
            and recorded.get("digest") == shard.digest
        )
        if reusable:
            skipped += 1
            completed += shard.count
            logger.info(
                "shard %d/%d unchanged, reusing (%s)",
                shard.index,
                len(plan),
                shard.file,
            )
            continue

        if shard_path.exists():
            logger.info(
                "shard %d/%d content changed, rebuilding (%s)",
                shard.index,
                len(plan),
                shard.file,
            )

        dropped = _write_shard(
            shard_path,
            adapter=adapter,
            entries=shard.entries,
            batch_size=batch_size,
            manifest=_manifest(adapter, resolved_dtype, resolved_device, shard.count),
            on_image_error=on_image_error,
            progress=lambda done, shard=shard: logger.info(
                "shard %d/%d: embedded %d/%d in shard",
                shard.index,
                len(plan),
                done,
                shard.count,
            ),
        )
        image_skipped += len(dropped)
        written_images += shard.count
        completed += shard.count
        _atomic_write_json(index_path, index_payload)

        elapsed = time.monotonic() - started
        rate = written_images / elapsed if elapsed > 0 else 0.0
        remaining = total - completed
        eta_minutes = (remaining / rate) / 60 if rate > 0 else 0.0
        logger.info(
            "shard %d/%d written (%d rows); %d/%d images done, %d shards reused, "
            "%d images unreadable, ETA ~%.1f min",
            shard.index,
            len(plan),
            shard.count - len(dropped),
            completed,
            total,
            skipped,
            image_skipped,
            eta_minutes,
        )

    _atomic_write_json(index_path, index_payload)
    logger.info(
        "sharded build complete: %d images in %d shards (%d reused, %d unreadable) -> %s",
        total,
        len(plan),
        skipped,
        image_skipped,
        out_dir,
    )
    return BuildSummary(
        out=out_dir,
        model_key=adapter.model_key,
        count=total,
        dim=adapter.dim,
        dtype=resolved_dtype,
        device=resolved_device,
        shards=len(plan),
        skipped=skipped,
        image_skipped=image_skipped,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m embedding_service.builder",
        description="Embed an image directory into a gzip JSONL vector bundle.",
    )
    parser.add_argument("--images", required=True, type=Path, help="directory of image files")
    out_group = parser.add_mutually_exclusive_group(required=True)
    out_group.add_argument("--out", type=Path, help="single output .jsonl.gz bundle path")
    out_group.add_argument(
        "--out-dir",
        type=Path,
        help=f"directory for a resumable sharded build ({BUILD_INDEX_FILENAME} + bundle-*.jsonl.gz)",
    )
    parser.add_argument(
        "--shard-size",
        type=int,
        default=DEFAULT_SHARD_SIZE,
        help="images per shard in --out-dir mode (default: %(default)s)",
    )
    parser.add_argument(
        "--fresh",
        action="store_true",
        help="ignore/remove an existing --out-dir build and rebuild every shard",
    )
    parser.add_argument(
        "--model-key",
        default=DEFAULT_MODEL_KEY,
        help="model_key to embed with (default: %(default)s)",
    )
    parser.add_argument(
        "--device",
        default=BUILDER_DEFAULT_DEVICE,
        help="cpu|cuda|auto (default: %(default)s)",
    )
    parser.add_argument(
        "--dtype",
        default=DEFAULT_DTYPE,
        help="fp32|bf16|auto (default: %(default)s)",
    )
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument("--limit", type=int, default=None, help="embed at most N images")
    parser.add_argument(
        "--on-duplicate-stem",
        choices=DUPLICATE_POLICIES,
        default="error",
        help="two files sharing a filename stem/uploadDate: error, skip both, or keep the first",
    )
    parser.add_argument(
        "--on-image-error",
        choices=IMAGE_ERROR_POLICIES,
        default="skip",
        help=(
            "an image that cannot be read/decoded: skip it and record it in "
            "*.skipped.jsonl, or abort the run (default: %(default)s)"
        ),
    )
    parser.add_argument(
        "--extensions",
        default=None,
        help=f"comma-separated extensions (default: {','.join(SUPPORTED_EXTENSIONS)})",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    args = _build_parser().parse_args(argv)
    common = {
        "images_dir": args.images,
        "model_key": args.model_key,
        "device": args.device,
        "dtype": args.dtype,
        "batch_size": args.batch_size,
        "limit": args.limit,
        "extensions": parse_extensions(args.extensions),
        "on_duplicate_stem": args.on_duplicate_stem,
        "on_image_error": args.on_image_error,
    }
    try:
        if args.out_dir is not None:
            summary = build_sharded_bundle(
                out_dir=args.out_dir,
                shard_size=args.shard_size,
                fresh=args.fresh,
                **common,
            )
        else:
            summary = build_bundle(out_path=args.out, **common)
    except (BuilderError, ConfigError) as error:
        logger.error("builder failed: %s", error)
        return 1

    if summary.shards:
        logger.info(
            "wrote %d vectors in %d shards (%d reused) (%s, %s, %s) to %s",
            summary.count,
            summary.shards,
            summary.skipped,
            summary.model_key,
            summary.dtype,
            summary.device,
            summary.out,
        )
    else:
        logger.info(
            "wrote %d vectors (%s, %s, %s) to %s",
            summary.count,
            summary.model_key,
            summary.dtype,
            summary.device,
            summary.out,
        )
    if summary.image_skipped:
        logger.warning(
            "%d images produced no vector (unreadable/undecodable); "
            "the incremental job will retry them",
            summary.image_skipped,
        )
        if summary.skipped_report is not None:
            logger.warning("skipped image report: %s", summary.skipped_report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
