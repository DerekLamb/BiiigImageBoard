# GPU builder

One-off bulk image embedding for the initial library build. The builder runs on a
GPU node (not prod), embeds an image directory with the same `model_key`/settings
as the service, and writes a **gzip JSONL vector bundle** (single file, or a
resumable sharded directory) that prod imports. Prod keeps the CPU-only internal
sidecar and is the only Mongo writer; the GPU node never touches the database.

- Builder: `src/embedding_service/builder.py` (`python -m embedding_service.builder`)
- Bundle format + end-to-end topology: `../plans/embeddings/05-deployment-topology.md`
- Importer: `app/src/lib/server/services/embedding/bundleImport.ts` (library) and
  `app/scripts/import-embedding-bundle.mjs` (CLI)

## Install CUDA torch (builder venv only — do not run these blindly)

The committed `Dockerfile`/`uv.lock` pin **CPU-only** torch from the `pytorch-cpu`
index in `pyproject.toml`. Leave that alone: prod stays CPU-only. The GPU node
gets CUDA torch in its own venv, installed locally (never committed):

```bash
cd embedding-service

# 1. Create the builder venv (Python 3.12, same as prod).
uv venv --python 3.12

# 2. Install the project but skip the CPU torch/torchvision pins.
uv sync --no-install-package torch --no-install-package torchvision

# 3. Install CUDA torch + torchvision from the wheel index matching your driver.
#    The cu tag is illustrative - use the one for the GPU box (cu128, cu129, ...).
uv pip install "torch>=2.8.0" "torchvision==0.29.1" \
  --index-url https://download.pytorch.org/whl/cu128

# 4. Verify the GPU is visible before a long build.
uv run python -c "import torch; print(torch.cuda.is_available(), torch.version.cuda)"
```

Do not change `pyproject.toml`/`uv.lock` for this: the GPU install is a local
builder-venv concern, so prod stays portable. The builder's CUDA path is not
exercised by the repo's CPU test env (`uv run pytest` uses a fake adapter).

## Environment

| Var | Default | Meaning |
|-----|---------|---------|
| `EMBEDDING_DEVICE` | `cpu` | `cpu` \| `cuda` \| `auto` (`auto` = cuda if available). The builder flag `--device` overrides it (builder default is `cuda`). |
| `EMBEDDING_DTYPE` | `fp32` | `fp32` \| `bf16` \| `auto` (`auto` = bf16 only where `torch.cuda.is_bf16_supported()`, else fp32). `fp16` is rejected. The builder flag `--dtype` overrides it. |
| `HF_HOME` | - | HuggingFace cache for the model weights; set it so the GPU node reuses a warm cache. |

## Run

```bash
# From embedding-service/ with the builder venv active.
uv run python -m embedding_service.builder \
  --images /data/biiig-image-build/images \
  --out /data/biiig-image-build/embedding-bundle.jsonl.gz \
  --model-key embeddinggemma-2_vis280_d768 \
  --device cuda --dtype fp32 --batch-size 16
```

Flags: `--images` (required dir), `--out` (single `.jsonl.gz`) **or**
`--out-dir` (resumable sharded directory) - exactly one is required,
`--shard-size` (default 5000), `--fresh` (rebuild an existing `--out-dir`),
`--model-key` (default `embeddinggemma-2_vis280_d768`), `--device` (default
`cuda`), `--dtype` (default `fp32`), `--batch-size` (default 8), `--limit` (embed
at most N), and `--extensions` (default `jpg,jpeg,png,webp,gif`).

Files are keyed by **filename stem = `uploadDate`** and processed in ascending
`uploadDate` order, so a bundle is deterministic. Rows are streamed per batch, so
memory stays bounded on large libraries.

## Resumable sharded builds (large libraries)

A single-file `--out` bundle is fine for a small library, but the ~100k-image /
~200 GB production build runs ~5 h on the GPU and must survive restarts. Use
`--out-dir DIR` instead: it writes `build-index.json` plus `bundle-0001.jsonl.gz`,
`bundle-0002.jsonl.gz`, ... Each shard is itself a normal bundle (a manifest line
followed by its rows), so shards are independently importable and together import
as one logical bundle.

```bash
# From embedding-service/ with the builder venv active.
uv run python -m embedding_service.builder \
  --images /data/biiig-image-build/images \
  --out-dir /data/biiig-image-build/bundles \
  --shard-size 5000 \
  --model-key embeddinggemma-2_vis280_d768 \
  --device cuda --dtype fp32 --batch-size 16
```

- `--out` and `--out-dir` are mutually exclusive; one is required. `--out` keeps
the exact single-file format unchanged.
- `--shard-size N` (default 5000) sets images per shard.
- `--fresh` discards any existing `--out-dir` build and rebuilds every shard.

### Shards are content-addressed, not positional

Each image is assigned to a shard by `sha256(uploadDate) % shard_count`, and the
shard count is pinned by the first run (and stored in `build-index.json`). This
matters because a production library is **live**: images are uploaded and
deleted while a multi-day build runs.

A positional plan (first N images → shard 1, next N → shard 2, ...) looks simpler
but is a trap: deleting one image shifts every later range, so every later shard
changes and the whole build is invalidated. That actually happened - one deleted
file discarded 11 completed shards. With hash partitioning, a change affects only
the shard that owns that image.

Resume: on start the directory is scanned and partitioned. A shard is reused when
its file exists **and** its recorded `digest` (over `uploadDate`/`filename`/`size`)
still matches the current content of that shard. Everything else is rebuilt.
Shards are written to `bundle-NNNN.jsonl.gz.tmp` and atomically renamed, so a
present shard is always complete; `build-index.json` is rewritten atomically after
each shard. Interruptions (dropped mount, reboot, Ctrl-C) are resumed by re-running
the same command.

**The builder never deletes completed shards unless you pass `--fresh`.** If
`build-index.json` was built with a different model identity or shard size while
shards are present, it raises an error telling you to use `--fresh` rather than
silently destroying hours of work.

`build-index.json`:

```json
{"format_version":2,"partition":"sha256-mod","shard_count":41,
 "model_key":"embeddinggemma-2_vis280_d768","dim":768,
 "dtype":"fp32","device":"cuda","vis_tokens":280,"batch_size":64,
 "shard_size":5000,"total":201431,"created_at":"...","updated_at":"...",
 "shards":[{"index":1,"file":"bundle-0001.jsonl.gz","count":4913,"digest":"..."}]}
```

Shard sizes are approximately `--shard-size` (hash balance, not exact). Memory
stays bounded: only one batch of image bytes and vectors is held at a time.

The build costs roughly **0.18 s/image** on this box's GPU (~5 h for 100k), so
the image mount must stay up for the whole run. If it drops, remount and re-run
the same command to resume.

## The dtype rule (read this before changing anything)

`dtype` is **not** part of `model_key`: it is precision, not a different vector
space, so bf16 and fp32 vectors land under the same key. Difference is small but
nonzero, so mixing them silently perturbs cosine rankings.

- **v1 uses `fp32` on both the builder and prod.** Do not deviate.
- A bundle built at one dtype must not be merged with incremental vectors at
  another. If you switch dtype, do a **full re-embed** on both sides: rebuild the
  bundle at the new dtype, re-import, and run an embedding job with
  `{"mode": "full"}`.
- `bf16` is opt-in (e.g. `--dtype bf16` on a bf16-capable GPU) and always
  requires that full re-embed. `fp16` is rejected at config load: it overflows
  EmbeddingGemma-2 and returns NaN/Inf.

## After the build

`scp` the bundle (or `scp -r` the whole `--out-dir`) to prod and import it with
`app/scripts/import-embedding-bundle.mjs` - `--bundle FILE` for a single file, or
`--bundle-dir DIR` to import every `bundle-*.jsonl.gz` in sorted order (see the
topology doc for the exact commands). The importer validates every shard's
`model_key`/`dim` against the Node registry, rejects cross-shard disagreement
before writing any row, stats the real prod files for mtime/size, and upserts
idempotently, so a re-run or an interrupted import is safe.

## Duplicate filename stems (same `uploadDate`)

Normally two files sharing a stem is an error. Real libraries sometimes contain
them as different images (e.g. `1756629234580.jpg` and `1756629234580.jpeg`), and
only one is the row the database references. Use:

```bash
--on-duplicate-stem skip    # produce no vector for either file (default: error)
--on-duplicate-stem first   # keep one, chosen by directory order (non-deterministic)
```

`skip` is the safe choice for a bulk build: those few images are left to the
normal incremental job on prod, which reads the database's `imagePath`.

## Unreadable / corrupt images

One truncated file used to abort a multi-hour build: the adapter decodes a whole
batch, so a single `OSError: image file is truncated` killed the run. Now a bad
image is isolated, retried on its own, and dropped:

```bash
--on-image-error skip    # default: drop it, log a WARNING, keep going
--on-image-error error   # abort instead (fail-loud for small runs)
```

Details:

- A failing batch is retried **one image at a time**, so its healthy neighbours
  still produce vectors.
- A file that cannot even be read (zero-byte, NFS error) is handled the same way.
- Skipped files are listed in `<bundle>.skipped.jsonl` in single-file mode and
  `bundle-NNNN.skipped.jsonl` next to the affected shard, with
  `uploadDate`/`filename`/`size`/`reason`.
- The shard manifest keeps its planned `count`; it may contain fewer rows. The
  importer does not rely on `count`, so shards stay importable.
- No vector is written for a skipped image. The normal incremental job on prod
  will retry it (and report it as failed if it is genuinely corrupt), so nothing
  is silently lost.
- `progress`/log lines count *processed* entries, so "embedded 5000/5000" is
  still accurate when files are skipped.
