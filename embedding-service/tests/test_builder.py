from __future__ import annotations

import base64
import gzip
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from embedding_service import builder
from embedding_service.builder import BuilderError, build_bundle, parse_extensions, scan_images
from embedding_service.models.embeddinggemma2 import EmbeddingGemma2Adapter
from embedding_service.vectors import decode_fp16_base64, l2_normalize

MODEL_KEY = "embeddinggemma-2_vis16_d4"
DIM = 4


def write_png(path: Path, color: tuple[int, int, int]) -> None:
    Image.new("RGB", (2, 2), color).save(path, format="PNG")


class FakeBuilderAdapter:
    model_name = "fake-model"
    model_revision = "fake-revision"

    def __init__(self, model_key: str) -> None:
        parsed = EmbeddingGemma2Adapter.parse_model_key(model_key)
        self.model_key = model_key
        self.dim = parsed.dim
        self.vision_tokens = parsed.vision_tokens

    def embed_images(self, blobs: list[bytes]) -> np.ndarray:
        vectors = [
            l2_normalize(np.full(self.dim, float(index + 1), dtype=np.float32))
            for index in range(len(blobs))
        ]
        return np.stack(vectors)


def read_bundle(path: Path) -> list[dict]:
    with gzip.open(path, "rt", encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def test_scan_orders_by_upload_date_and_skips_unsupported(tmp_path: Path) -> None:
    for stem in ("1002", "1000", "1001"):
        write_png(tmp_path / f"{stem}.png", (1, 2, 3))
    (tmp_path / "notes.txt").write_text("ignore me")
    (tmp_path / "1003.gif").write_bytes(b"not really a gif")

    entries = scan_images(tmp_path, builder.SUPPORTED_EXTENSIONS)

    assert [entry.upload_date for entry in entries] == ["1000", "1001", "1002", "1003"]


def test_parse_extensions_normalizes_and_defaults() -> None:
    assert parse_extensions(None) == builder.SUPPORTED_EXTENSIONS
    assert parse_extensions(".JPG, png") == ("jpg", "png")
    with pytest.raises(BuilderError):
        parse_extensions(" , ")


def test_build_bundle_writes_manifest_and_streams_rows(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    images_dir.mkdir()
    for stem, color in (("1000", (10, 0, 0)), ("1002", (0, 10, 0)), ("1001", (0, 0, 10))):
        write_png(images_dir / f"{stem}.png", color)
    out_path = tmp_path / "bundle.jsonl.gz"

    created: list[tuple[str, str, str]] = []

    def factory(model_key: str, device: str, dtype: str) -> FakeBuilderAdapter:
        created.append((model_key, device, dtype))
        return FakeBuilderAdapter(model_key)

    summary = build_bundle(
        images_dir=images_dir,
        out_path=out_path,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        batch_size=2,
        adapter_factory=factory,
    )

    assert summary.count == 3
    assert summary.dim == DIM
    assert summary.dtype == "fp32"
    assert summary.device == "cpu"
    assert created == [(MODEL_KEY, "cpu", "fp32")]

    lines = read_bundle(out_path)
    manifest = lines[0]
    assert manifest["type"] == "manifest"
    assert manifest["format_version"] == 1
    assert manifest["model_key"] == MODEL_KEY
    assert manifest["dim"] == DIM
    assert manifest["dtype"] == "fp32"
    assert manifest["device"] == "cpu"
    assert manifest["model_name"] == "fake-model"
    assert manifest["model_revision"] == "fake-revision"
    assert manifest["vis_tokens"] == 16
    assert manifest["count"] == 3
    assert manifest["created_at"].endswith("Z")

    rows = lines[1:]
    assert [row["uploadDate"] for row in rows] == ["1000", "1001", "1002"]
    assert all(row["type"] == "row" for row in rows)
    assert len(rows) == manifest["count"]
    for row in rows:
        raw = base64.b64decode(row["vector"])
        assert len(raw) == DIM * 2
        decoded = decode_fp16_base64(row["vector"])
        assert decoded.shape == (DIM,)
        assert np.isfinite(decoded).all()


def test_build_bundle_applies_limit(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    images_dir.mkdir()
    for stem in ("1000", "1001", "1002"):
        write_png(images_dir / f"{stem}.png", (1, 1, 1))
    out_path = tmp_path / "bundle.jsonl.gz"

    build_bundle(
        images_dir=images_dir,
        out_path=out_path,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        limit=2,
        adapter_factory=lambda key, device, dtype: FakeBuilderAdapter(key),
    )

    lines = read_bundle(out_path)
    assert lines[0]["count"] == 2
    assert [row["uploadDate"] for row in lines[1:]] == ["1000", "1001"]


def test_build_bundle_fails_on_empty_directory(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    images_dir.mkdir()

    with pytest.raises(BuilderError, match="no supported images"):
        build_bundle(
            images_dir=images_dir,
            out_path=tmp_path / "bundle.jsonl.gz",
            model_key=MODEL_KEY,
            device="cpu",
            dtype="fp32",
            adapter_factory=lambda key, device, dtype: FakeBuilderAdapter(key),
        )


def test_build_bundle_rejects_fp16(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    images_dir.mkdir()
    write_png(images_dir / "1000.png", (1, 1, 1))

    with pytest.raises(ValueError, match="NaN"):
        build_bundle(
            images_dir=images_dir,
            out_path=tmp_path / "bundle.jsonl.gz",
            model_key=MODEL_KEY,
            device="cpu",
            dtype="fp16",
            adapter_factory=lambda key, device, dtype: FakeBuilderAdapter(key),
        )
