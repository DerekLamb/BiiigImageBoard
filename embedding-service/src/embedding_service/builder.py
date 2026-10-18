from __future__ import annotations

import argparse
import gzip
import json
import logging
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


def scan_images(images_dir: Path, extensions: Sequence[str]) -> list[ImageEntry]:
    if not images_dir.is_dir():
        raise BuilderError(f"--images directory does not exist: {images_dir}")

    allowed = {extension.lower().lstrip(".") for extension in extensions}
    entries: list[ImageEntry] = []
    seen: dict[str, Path] = {}
    for path in images_dir.iterdir():
        if not path.is_file():
            continue
        if path.suffix.lower().lstrip(".") not in allowed:
            continue
        upload_date = path.stem
        previous = seen.get(upload_date)
        if previous is not None:
            raise BuilderError(
                f"duplicate uploadDate '{upload_date}' from {previous.name} and {path.name}"
            )
        seen[upload_date] = path
        entries.append(
            ImageEntry(
                upload_date=upload_date,
                path=path,
                filename=path.name,
                size=path.stat().st_size,
            )
        )

    entries.sort(key=lambda entry: _sort_key(entry.upload_date))
    return entries


def _default_adapter_factory(model_key: str, device: str, dtype: str) -> BaseEmbeddingAdapter:
    return EmbeddingGemma2Adapter(model_key, device=device, dtype=dtype)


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

    resolved_device = resolve_device(normalize_device(device))
    resolved_dtype = resolve_dtype(normalize_dtype(dtype))

    entries = scan_images(images_dir, extensions)
    if limit is not None:
        entries = entries[:limit]
    if not entries:
        raise BuilderError(f"no supported images found in {images_dir}")

    factory = adapter_factory or _default_adapter_factory
    adapter = factory(model_key, resolved_device, resolved_dtype)

    manifest = {
        "type": "manifest",
        "format_version": FORMAT_VERSION,
        "model_key": adapter.model_key,
        "dim": adapter.dim,
        "dtype": resolved_dtype,
        "device": resolved_device,
        "model_name": adapter.model_name,
        "model_revision": adapter.model_revision,
        "vis_tokens": adapter.vision_tokens,
        "count": len(entries),
        "created_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }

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

    written = 0
    with gzip.open(out_path, "wt", encoding="utf-8") as handle:
        handle.write(json.dumps(manifest, separators=(",", ":")) + "\n")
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
            logger.info("embedded %d/%d images", written, len(entries))

    logger.info("bundle complete: %d rows -> %s", written, out_path)
    return BuildSummary(
        out=out_path,
        model_key=adapter.model_key,
        count=written,
        dim=adapter.dim,
        dtype=resolved_dtype,
        device=resolved_device,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m embedding_service.builder",
        description="Embed an image directory into a gzip JSONL vector bundle.",
    )
    parser.add_argument("--images", required=True, type=Path, help="directory of image files")
    parser.add_argument("--out", required=True, type=Path, help="output .jsonl.gz bundle path")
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
        "--extensions",
        default=None,
        help=f"comma-separated extensions (default: {','.join(SUPPORTED_EXTENSIONS)})",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    args = _build_parser().parse_args(argv)
    try:
        summary = build_bundle(
            images_dir=args.images,
            out_path=args.out,
            model_key=args.model_key,
            device=args.device,
            dtype=args.dtype,
            batch_size=args.batch_size,
            limit=args.limit,
            extensions=parse_extensions(args.extensions),
        )
    except (BuilderError, ConfigError) as error:
        logger.error("builder failed: %s", error)
        return 1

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
