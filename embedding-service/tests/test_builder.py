from __future__ import annotations

import base64
import gzip
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from embedding_service import builder
from embedding_service.builder import (
    BuilderError,
    build_bundle,
    build_sharded_bundle,
    parse_extensions,
    scan_images,
)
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


class RecordingBuilderAdapter(FakeBuilderAdapter):
    """FakeBuilderAdapter that records the size of every embed_images call."""

    def __init__(self, model_key: str, record: list[int]) -> None:
        super().__init__(model_key)
        self._record = record

    def embed_images(self, blobs: list[bytes]) -> np.ndarray:
        self._record.append(len(blobs))
        return super().embed_images(blobs)


def recording_factory(record: list[int]):
    return lambda model_key, device, dtype: RecordingBuilderAdapter(model_key, record)


def write_images(images_dir: Path, stems: list[str]) -> None:
    images_dir.mkdir(exist_ok=True)
    for stem in stems:
        write_png(images_dir / f"{stem}.png", (1, 2, 3))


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


def test_build_sharded_writes_shards_and_index(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "1001", "1002", "1003", "1004"])
    out_dir = tmp_path / "out"

    summary = build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=lambda key, device, dtype: FakeBuilderAdapter(key),
    )

    assert summary.count == 5
    assert summary.shards == 3
    assert summary.skipped == 0

    shard_files = sorted(path.name for path in out_dir.glob("bundle-*.jsonl.gz"))
    assert shard_files == [
        "bundle-0001.jsonl.gz",
        "bundle-0002.jsonl.gz",
        "bundle-0003.jsonl.gz",
    ]

    first, second, third = (read_bundle(out_dir / name) for name in shard_files)
    # Every shard is a normal bundle: a manifest line, then its rows.
    assert first[0]["type"] == "manifest"
    assert first[0]["count"] == 2
    assert first[0]["model_key"] == MODEL_KEY
    assert first[0]["dim"] == DIM
    assert [row["uploadDate"] for row in first[1:]] == ["1000", "1001"]
    assert second[0]["count"] == 2
    assert [row["uploadDate"] for row in second[1:]] == ["1002", "1003"]
    assert third[0]["count"] == 1
    assert [row["uploadDate"] for row in third[1:]] == ["1004"]

    index = json.loads((out_dir / "build-index.json").read_text())
    assert index["format_version"] == 1
    assert index["model_key"] == MODEL_KEY
    assert index["dim"] == DIM
    assert index["dtype"] == "fp32"
    assert index["device"] == "cpu"
    assert index["vis_tokens"] == 16
    assert index["shard_size"] == 2
    assert index["total"] == 5
    assert [entry["uploadDate"] for entry in index["entries"]] == [
        "1000",
        "1001",
        "1002",
        "1003",
        "1004",
    ]
    assert [(shard["index"], shard["from"], shard["to"], shard["count"]) for shard in index["shards"]] == [
        (1, 0, 2, 2),
        (2, 2, 4, 2),
        (3, 4, 5, 1),
    ]
    # Atomic writes leave no partial files behind.
    assert list(out_dir.glob("*.tmp")) == []


def test_build_sharded_resume_rewrites_only_missing_shard(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "1001", "1002", "1003", "1004"])
    out_dir = tmp_path / "out"
    record: list[int] = []

    build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )
    assert record == [2, 2, 1]

    shard1 = (out_dir / "bundle-0001.jsonl.gz").read_bytes()
    shard3 = (out_dir / "bundle-0003.jsonl.gz").read_bytes()
    (out_dir / "bundle-0002.jsonl.gz").unlink()

    record.clear()
    summary = build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )

    assert summary.skipped == 2
    assert summary.shards == 3
    # Only the deleted shard was re-embedded; the untouched shards are byte-identical.
    assert record == [2]
    assert (out_dir / "bundle-0001.jsonl.gz").read_bytes() == shard1
    assert (out_dir / "bundle-0003.jsonl.gz").read_bytes() == shard3
    assert (out_dir / "bundle-0002.jsonl.gz").exists()
    assert list(out_dir.glob("*.tmp")) == []


def test_build_sharded_entries_mismatch_starts_fresh(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "1001", "1002", "1003"])
    out_dir = tmp_path / "out"
    record: list[int] = []

    build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )
    assert record == [2, 2]

    # A new image changes the ordered entry set; the recorded shards are stale.
    write_png(images_dir / "1004.png", (9, 9, 9))
    record.clear()
    summary = build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )

    assert summary.skipped == 0
    assert summary.shards == 3
    assert record == [2, 2, 1]
    index = json.loads((out_dir / "build-index.json").read_text())
    assert index["total"] == 5
    assert sorted(path.name for path in out_dir.glob("bundle-*.jsonl.gz")) == [
        "bundle-0001.jsonl.gz",
        "bundle-0002.jsonl.gz",
        "bundle-0003.jsonl.gz",
    ]


def test_build_sharded_fresh_rebuilds_every_shard(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "1001", "1002", "1003"])
    out_dir = tmp_path / "out"
    record: list[int] = []

    build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )
    assert record == [2, 2]

    record.clear()
    summary = build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        fresh=True,
        adapter_factory=recording_factory(record),
    )

    assert summary.skipped == 0
    assert summary.shards == 2
    assert record == [2, 2]


def test_build_sharded_changed_shard_size_rebuilds(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "1001", "1002", "1003"])
    out_dir = tmp_path / "out"
    record: list[int] = []

    build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=2,
        adapter_factory=recording_factory(record),
    )
    assert record == [2, 2]

    # Different shard boundaries must not reuse files named bundle-0001...
    record.clear()
    summary = build_sharded_bundle(
        images_dir=images_dir,
        out_dir=out_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        shard_size=3,
        adapter_factory=recording_factory(record),
    )

    assert summary.skipped == 0
    assert summary.shards == 2
    assert record == [3, 1]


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


def test_scan_duplicate_stem_errors_by_default(tmp_path: Path) -> None:
    write_png(tmp_path / "1000.png", (1, 2, 3))
    write_png(tmp_path / "1000.jpg", (4, 5, 6))
    with pytest.raises(BuilderError, match="duplicate uploadDate"):
        scan_images(tmp_path, ("png", "jpg"))


def test_scan_duplicate_stem_skip_drops_both(tmp_path: Path) -> None:
    write_png(tmp_path / "1000.png", (1, 2, 3))
    write_png(tmp_path / "1000.jpg", (4, 5, 6))
    write_png(tmp_path / "1001.png", (7, 8, 9))
    entries = scan_images(tmp_path, ("png", "jpg"), on_duplicate_stem="skip")
    assert [entry.upload_date for entry in entries] == ["1001"]


def test_scan_duplicate_stem_first_keeps_one(tmp_path: Path) -> None:
    write_png(tmp_path / "1000.png", (1, 2, 3))
    write_png(tmp_path / "1000.jpg", (4, 5, 6))
    entries = scan_images(tmp_path, ("png", "jpg"), on_duplicate_stem="first")
    assert len(entries) == 1
    assert entries[0].upload_date == "1000"
    assert entries[0].filename in {"1000.png", "1000.jpg"}


class DecodingBuilderAdapter(FakeBuilderAdapter):
    """FakeBuilderAdapter that actually decodes blobs, like the real adapter.

    A truncated/corrupt file therefore raises from `embed_images`, which is the
    failure mode that killed a real 8-hour build (OSError: image file is truncated).
    """

    def embed_images(self, blobs: list[bytes]) -> np.ndarray:
        import io

        [Image.open(io.BytesIO(blob)).convert("RGB") for blob in blobs]
        return super().embed_images(blobs)


def decoding_factory():
    return lambda model_key, device, dtype: DecodingBuilderAdapter(model_key)


def write_truncated_png(path: Path) -> None:
    write_png(path, (9, 9, 9))
    data = path.read_bytes()
    path.write_bytes(data[: max(1, len(data) // 2)])


def test_truncated_image_is_skipped_and_recorded(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "2000", "3000", "4000"])
    write_truncated_png(images_dir / "2000.png")
    (images_dir / "3000.png").write_bytes(b"")  # zero-byte file, also undecodable

    out_path = tmp_path / "bundle.jsonl.gz"
    summary = build_bundle(
        images_dir=images_dir,
        out_path=out_path,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        batch_size=2,
        extensions=("png",),
        adapter_factory=decoding_factory(),
    )

    records = read_bundle(out_path)
    manifest, rows = records[0], records[1:]
    assert manifest["type"] == "manifest"
    assert [row["uploadDate"] for row in rows] == ["1000", "4000"]
    assert summary.count == 2
    assert summary.image_skipped == 2
    assert summary.skipped_report is not None
    report = [
        json.loads(line)
        for line in summary.skipped_report.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    assert sorted(item["uploadDate"] for item in report) == ["2000", "3000"]
    assert all(item["reason"] for item in report)


def test_bad_image_in_middle_of_batch_does_not_drop_its_neighbours(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["10", "20", "30", "40", "50"])
    write_truncated_png(images_dir / "30.png")

    out_path = tmp_path / "bundle.jsonl.gz"
    build_bundle(
        images_dir=images_dir,
        out_path=out_path,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        batch_size=4,  # 20,30,40 share one batch: 30 fails, 20/40 must survive
        extensions=("png",),
        adapter_factory=decoding_factory(),
    )

    rows = read_bundle(out_path)[1:]
    assert [row["uploadDate"] for row in rows] == ["10", "20", "40", "50"]


def test_on_image_error_error_aborts_the_run(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "2000"])
    write_truncated_png(images_dir / "1000.png")

    with pytest.raises(BuilderError, match="failed to embed 1000.png"):
        build_bundle(
            images_dir=images_dir,
            out_path=tmp_path / "bundle.jsonl.gz",
            model_key=MODEL_KEY,
            device="cpu",
            dtype="fp32",
            batch_size=2,
            extensions=("png",),
            on_image_error="error",
            adapter_factory=decoding_factory(),
        )


def test_invalid_on_image_error_policy_is_rejected(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000"])
    with pytest.raises(BuilderError, match="--on-image-error"):
        build_bundle(
            images_dir=images_dir,
            out_path=tmp_path / "bundle.jsonl.gz",
            model_key=MODEL_KEY,
            on_image_error="explode",
            extensions=("png",),
        )


def test_sharded_build_writes_skipped_report_next_to_shard(tmp_path: Path) -> None:
    images_dir = tmp_path / "images"
    write_images(images_dir, ["1000", "2000", "3000", "4000"])
    write_truncated_png(images_dir / "3000.png")

    out_dir = tmp_path / "shards"
    summary = build_sharded_bundle(
        out_dir=out_dir,
        images_dir=images_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        batch_size=2,
        shard_size=2,
        extensions=("png",),
        adapter_factory=decoding_factory(),
    )

    assert summary.image_skipped == 1
    assert (out_dir / "bundle-0001.jsonl.gz").exists()
    assert (out_dir / "bundle-0002.jsonl.gz").exists()
    report_path = out_dir / "bundle-0002.skipped.jsonl"
    assert report_path.exists()
    report = [json.loads(line) for line in report_path.read_text().splitlines() if line.strip()]
    assert [item["uploadDate"] for item in report] == ["3000"]
    # A shard with a skipped image is still complete and still importable.
    rows = read_bundle(out_dir / "bundle-0002.jsonl.gz")
    assert rows[0]["count"] == 2  # planned entries
    assert [row["uploadDate"] for row in rows[1:]] == ["4000"]
    assert not (out_dir / "bundle-0001.skipped.jsonl").exists()

    # Resume still reuses both shards and leaves the report untouched.
    again = build_sharded_bundle(
        out_dir=out_dir,
        images_dir=images_dir,
        model_key=MODEL_KEY,
        device="cpu",
        dtype="fp32",
        batch_size=2,
        shard_size=2,
        extensions=("png",),
        adapter_factory=decoding_factory(),
    )
    assert again.skipped == 2
    assert report_path.exists()
