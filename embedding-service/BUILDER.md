# GPU builder

One-off bulk image embedding for the initial library build. The builder runs on a
GPU node (not prod), embeds an image directory with the same `model_key`/settings
as the service, and writes a **gzip JSONL vector bundle** that prod imports.
Prod keeps the CPU-only internal sidecar and is the only Mongo writer; the GPU
node never touches the database.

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

Flags: `--images` (required dir), `--out` (required `.jsonl.gz`), `--model-key`
(default `embeddinggemma-2_vis280_d768`), `--device` (default `cuda`), `--dtype`
(default `fp32`), `--batch-size` (default 8), `--limit` (embed at most N), and
`--extensions` (default `jpg,jpeg,png,webp,gif`).

Files are keyed by **filename stem = `uploadDate`** and processed in ascending
`uploadDate` order, so a bundle is deterministic. Rows are streamed per batch, so
memory stays bounded on large libraries.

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

`scp` the bundle to prod and import it with
`app/scripts/import-embedding-bundle.mjs` (see the topology doc for the exact
commands). The importer validates `model_key`/`dim` against the Node registry,
stats the real prod files for mtime/size, and upserts idempotently, so a re-run
or an interrupted import is safe.
