from __future__ import annotations

import argparse
import gzip
import json
import logging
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
INDEX_FORMAT_VERSION = 1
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


@dataclass(frozen=True)
class ShardPlan:
    """One shard of a sharded build.

    `from_index`/`to_index` are half-open 0-based indices into the ordered image
    entry list, matching Python range semantics.
    """

    index: int
    file: str
    from_index: int
    to_index: int
    count: int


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


def _write_rows(
    handle,
    *,
    adapter: BaseEmbeddingAdapter,
    entries: Sequence[ImageEntry],
    batch_size: int,
    progress: Callable[[int], None] | None = None,
) -> int:
    """Embed `entries` and stream one JSONL row per image into `handle`.

    Only one batch of image bytes and vectors is held at a time, so memory stays
    bounded on large libraries.
    """
    written = 0
    for start in range(0, len(entries), batch_size):
        batch = entries[start : start + batch_size]
        blobs = [entry.path.read_bytes() for entry in batch]
        vectors = np.asarray(adapter.embed_images(blobs), dtype=np.float32)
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
        for entry, vector in zip(batch, vectors):
            row = {
                "type": "row",
                "uploadDate": entry.upload_date,
                "filename": entry.filename,
                "size": entry.size,
                "vector": encode_fp16_base64(vector),
            }
            handle.write(json.dumps(row, separators=(",", ":")) + "\n")
        written += len(batch)
        if progress is not None:
            progress(written)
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

    with gzip.open(out_path, "wt", encoding="utf-8") as handle:
        handle.write(json.dumps(manifest, separators=(",", ":")) + "\n")
        written = _write_rows(
            handle,
            adapter=adapter,
            entries=entries,
            batch_size=batch_size,
            progress=lambda done: logger.info("embedded %d/%d images", done, len(entries)),
        )

    logger.info("bundle complete: %d rows -> %s", written, out_path)
    return BuildSummary(
        out=out_path,
        model_key=adapter.model_key,
        count=written,
        dim=adapter.dim,
        dtype=resolved_dtype,
        device=resolved_device,
    )


def _shard_filename(index: int) -> str:
    return f"bundle-{index:04d}.jsonl.gz"


def _plan_shards(total_entries: int, shard_size: int) -> list[ShardPlan]:
    plan: list[ShardPlan] = []
    for start in range(0, total_entries, shard_size):
        end = min(start + shard_size, total_entries)
        index = len(plan) + 1
        plan.append(
            ShardPlan(
                index=index,
                file=_shard_filename(index),
                from_index=start,
                to_index=end,
                count=end - start,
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


def _index_matches(
    index: dict,
    *,
    adapter: BaseEmbeddingAdapter,
    dtype: str,
    device: str,
    shard_size: int,
    entries: Sequence[ImageEntry],
) -> bool:
    """True when an existing index describes exactly the current build.

    A changed model identity, dtype, device, shard size, or ordered image set
    (uploadDate/filename/size) means the recorded shards are not reusable.
    """
    if index.get("format_version") != INDEX_FORMAT_VERSION:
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

    recorded = index.get("entries")
    if not isinstance(recorded, list) or len(recorded) != len(entries):
        return False
    for record, entry in zip(recorded, entries):
        if not isinstance(record, dict):
            return False
        if record.get("uploadDate") != entry.upload_date:
            return False
        if record.get("filename") != entry.filename:
            return False
        if record.get("size") != entry.size:
            return False
    return True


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


def _write_shard(
    shard_path: Path,
    *,
    adapter: BaseEmbeddingAdapter,
    entries: Sequence[ImageEntry],
    batch_size: int,
    manifest: dict,
    progress: Callable[[int], None] | None = None,
) -> None:
    """Write one shard to `*.tmp`, then atomically rename it into place.

    A present `bundle-*.jsonl.gz` is therefore always a complete shard.
    """
    tmp_path = shard_path.with_name(shard_path.name + ".tmp")
    try:
        with gzip.open(tmp_path, "wt", encoding="utf-8") as handle:
            handle.write(json.dumps(manifest, separators=(",", ":")) + "\n")
            _write_rows(
                handle,
                adapter=adapter,
                entries=entries,
                batch_size=batch_size,
                progress=progress,
            )
        os.replace(tmp_path, shard_path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def _index_payload(
    *,
    adapter: BaseEmbeddingAdapter,
    dtype: str,
    device: str,
    batch_size: int,
    shard_size: int,
    total: int,
    created_at: str,
    entries: Sequence[ImageEntry],
    shards: Sequence[dict],
) -> dict:
    return {
        "format_version": INDEX_FORMAT_VERSION,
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
        "entries": [
            {"uploadDate": entry.upload_date, "filename": entry.filename, "size": entry.size}
            for entry in entries
        ],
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

    entries = _resolve_entries(images_dir, extensions, limit, on_duplicate_stem)
    adapter, resolved_dtype, resolved_device = _make_adapter(
        model_key, device, dtype, adapter_factory
    )

    out_dir.mkdir(parents=True, exist_ok=True)
    index_path = out_dir / BUILD_INDEX_FILENAME
    plan = _plan_shards(len(entries), shard_size)

    existing = None if fresh else _load_index(index_path)
    resume = existing is not None and _index_matches(
        existing,
        adapter=adapter,
        dtype=resolved_dtype,
        device=resolved_device,
        shard_size=shard_size,
        entries=entries,
    )

    if fresh or not resume:
        _clear_shards(out_dir)
    else:
        _remove_incomplete_shards(out_dir)
    if not resume and not fresh and existing is not None:
        logger.warning(
            "%s does not match the current scan; rebuilding all %d shards in %s",
            BUILD_INDEX_FILENAME,
            len(plan),
            out_dir,
        )

    created_at = _utcnow()
    if resume and isinstance(existing.get("created_at"), str):
        created_at = existing["created_at"]

    shard_records = [
        {
            "index": shard.index,
            "file": shard.file,
            "count": shard.count,
            "from": shard.from_index,
            "to": shard.to_index,
        }
        for shard in plan
    ]
    index_payload = _index_payload(
        adapter=adapter,
        dtype=resolved_dtype,
        device=resolved_device,
        batch_size=batch_size,
        shard_size=shard_size,
        total=len(entries),
        created_at=created_at,
        entries=entries,
        shards=shard_records,
    )

    total = len(entries)
    skipped = 0
    written_images = 0
    completed = 0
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
        if resume and shard_path.exists():
            skipped += 1
            completed += shard.count
            logger.info(
                "shard %d/%d already present, skipping (%s)",
                shard.index,
                len(plan),
                shard.file,
            )
            continue

        _write_shard(
            shard_path,
            adapter=adapter,
            entries=entries[shard.from_index : shard.to_index],
            batch_size=batch_size,
            manifest=_manifest(adapter, resolved_dtype, resolved_device, shard.count),
            progress=lambda done, shard=shard: logger.info(
                "shard %d/%d: embedded %d/%d in shard",
                shard.index,
                len(plan),
                done,
                shard.count,
            ),
        )
        written_images += shard.count
        completed += shard.count
        _atomic_write_json(index_path, index_payload)

        elapsed = time.monotonic() - started
        rate = written_images / elapsed if elapsed > 0 else 0.0
        remaining = total - completed
        eta_minutes = (remaining / rate) / 60 if rate > 0 else 0.0
        logger.info(
            "shard %d/%d written (%d rows); %d/%d images done, %d skipped, ETA ~%.1f min",
            shard.index,
            len(plan),
            shard.count,
            completed,
            total,
            skipped,
            eta_minutes,
        )

    _atomic_write_json(index_path, index_payload)
    logger.info(
        "sharded build complete: %d images in %d shards (%d reused) -> %s",
        total,
        len(plan),
        skipped,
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
