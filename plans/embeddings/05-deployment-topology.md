# Deployment topology: external API + GPU initial build

Question from the operator: can the Python embedding endpoint live as an external
API, and can a GPU node (like this box) run the *initial* bulk embedding build?
This doc frames the workloads, the options, and a recommendation. The option-2
builder + import path is now implemented; see "Implemented: option 2" at the end
for the chosen format, the dtype decision, and the exact commands.

## Workloads differ, so the answer differs per workload

| Workload | Input | Compute | Needs Mongo? | Frequency |
|----------|-------|---------|--------------|-----------|
| Bulk image embed (initial 10k–50k) | image bytes (~2 MB each, ~100 GB) | heavy, GPU-worthy | no (write-only vectors) | once, then rarely |
| Incremental image embed | a few new images | light-medium | no | per upload batch |
| Query text embed | one short string | trivial (~ms, 270M text encoder) | no | per search |
| Map fit (UMAP/HDBSCAN/density) | vectors + prompts | CPU-bound, minutes | **yes, read-only** | on demand |

Key consequence: **`/map/fit` cannot move to an external API** unless it can reach
the DB or receive the whole vector set. Text search is cheap enough that CPU on
the prod box is fine. Only the *bulk image build* strongly wants a GPU.

## Options

### 1. Keep it local (current design)
Prod runs the internal CPU sidecar for everything. Initial 50k build ≈ 60 h CPU
(measured ~4.4 s/img). Correct and secure, impractical for the first build.
Keep as the steady-state.

### 2. Local sidecar + offline GPU "builder" + vector import  ← recommended for the build
- Prod keeps the internal sidecar for `/map/fit` and query text embedding.
- GPU node runs a one-off **builder**: embeds the image library with the same
  `model_key`/settings and emits a **vector bundle**. Prod **imports** it
  (Node stays the sole Mongo writer; upsert by `imageId+modelKey`, idempotent,
  resumable).
- No 100 GB upload to an HTTP API; GPU is used only where it pays off.

Bundle format (portable, versioned) — implemented as a single gzip JSONL file:
```
# line 1
{"type":"manifest","format_version":1,"model_key":"...","dim":768,
 "dtype":"fp32","device":"cuda","model_name":"google/embeddinggemma-2",
 "model_revision":"main","vis_tokens":280,"count":42000,"created_at":"ISO"}
# then one line per image
{"type":"row","uploadDate":"1786767519495","filename":"1786767519495.jpg",
 "size":204810,"vector":"<base64 little-endian float16, dim*2 bytes>"}
```
Rows stream in ascending `uploadDate` (filename stem) order. The importer
validates `manifest.model_key`/`dim` against the explicit Node registry before
writing anything, then upserts fp16 vectors keyed by `imageId+modelKey`.

### 3. External embedding API, prod calls it for everything
Host `/embed/*` on a GPU/CPU provider; prod sends images and text over HTTPS.
- Good for query-time text and small incremental batches.
- Bad for the initial build: ~100 GB image egress, per-request latency, and a
  hard availability dependency for search.
- `/map/fit` stays local (needs Mongo). Requires splitting the base URL by
  capability (see "config changes" below).

### 4. Hybrid (the likely end state)
- **External API** = stateless `/embed/texts` + `/embed/images` (no Mongo), for
  query-time text and optional offload of incremental batches.
- **Local sidecar** = `/map/fit` (Mongo read-only) + fallback text embedding.
- **GPU builder** = option 2 for the initial build.
The `EmbeddingModel` adapter is already just a URL + token, so external vs local
is a config choice, not a rewrite (see `03-swappability.md`).

## Config changes needed to support external vs local
Currently one `EMBEDDING_SERVICE_URL` serves both `/embed/*` and `/map/fit`.
Split into capability URLs (defaulting to the single value):
- `EMBEDDING_EMBED_URL` (image/text) — may point at the external API.
- `EMBEDDING_MAP_URL` (map fit) — stays the internal/local service.
Plus `EMBEDDING_INTERNAL_TOKEN` per target (or per-URL tokens).
**Implemented:** `serviceClient.ts` now resolves `EMBEDDING_EMBED_URL` /
`EMBEDDING_MAP_URL` and optional `EMBEDDING_EMBED_TOKEN` / `EMBEDDING_MAP_TOKEN`
(each falling back to `EMBEDDING_SERVICE_URL` / `EMBEDDING_INTERNAL_TOKEN`).
`modelRegistry` descriptors expose the embed URL; `/map/fit` always uses the
map URL. Deployments that only set `EMBEDDING_SERVICE_URL` are unchanged.

## Security for an external API
- TLS via the existing nginx; token auth (rotate), preferably HMAC-signed bodies.
- IP allowlist to the prod app; rate limit; strict request-size caps; no Mongo
  credentials in the external service.
- Never expose `/map/fit` or Mongo externally.
- The current single shared token is fine for an internal network; for a public
  endpoint prefer per-client tokens + mTLS or signed requests.

## GPU build notes
- This box: CMP 170HX, compute 8.0, bf16 supported, CUDA 13.2. With
  `EMBEDDING_DTYPE=auto` the adapter resolves to bf16 here; v1 instead pins
  `fp32` on both sides (see "Dtype decision" below), so this is only relevant if
  bf16 is deliberately adopted later.
- `model_key` excludes dtype by design, so GPU-bf16 and CPU-fp32 vectors share a
  space. Difference is small but nonzero; keep the *initial build* and the
  *incremental* runs at the same dtype.
- The builder needs a CUDA torch install; the committed Dockerfile/uv lock is
  CPU-only. Use a separate builder profile/env rather than changing the prod
  image (keep prod portable).
- The builder needs image access: rsync the library to the GPU node, or mount the
  same volume. It must apply the identical dirty rule (mtime/size) so imports
  line up with incremental runs.

## GPU rehearsal results (2026-10-18, this box)

Separate CUDA builder venv (`/home/deer/.venvs/bib-builder`, torch 2.14.1+cu130,
torchvision 0.29.1+cu130) keeps the service venv CPU-only.

- Builder on the 37-image dev set: **~12 s on CUDA** vs **~2 min on CPU** (fp32).
- CPU fp32 bundle vs GPU fp32 bundle, 37 rows compared: min cosine
  **0.99999994**, max |Δcomponent| 6.1e-05, max L2 ~9.9e-05, unit norms intact.
- Import run: `imported 32, missing 5, failed 0`; idempotent on re-run;
  search/similar correct after overwrite.

Conclusion: pinning fp32 on builder and prod yields interchangeable vectors;
the GPU path is validated. The real-library build only needs the images on this
box.

## Recommended sequence
1. Phase 6 review + commit the current local feature.
2. Implement the **builder + import** path (option 2) and split the capability
   URLs. This unblocks the 50k initial build on a GPU node without touching prod.
3. Only if/when a second consumer or multi-deployment need appears, add the
   external API (option 4) behind the split URLs.

## Open questions for the operator
1. For the initial build, is the GPU node able to **read the image library**
   (rsync/share), or must images be uploaded? This decides builder vs API.
2. Is the vector **bundle-and-import** acceptable, or do you want the GPU node to
   write Mongo directly (requires DB access from the GPU node)?
3. Do you want an external `/embed` API now, or only the GPU builder for the
   first build (external API later)?
4. GPU provider: this self-managed box, or a rented GPU (Modal/RunPod/etc.)?
5. Builder dtype: bf16 on GPU (recommended) — confirm you accept mixing bf16 build
   vectors with fp32 incremental vectors under one `model_key`.
   **Resolved:** use **fp32 on both the GPU builder and prod**. One dtype under
   one `model_key` keeps build and incremental vectors in the same space; bf16
   stays opt-in and requires a full re-embed if adopted later.

## Implemented: option 2 (offline GPU builder + vector import)

Chosen shape: prod keeps the CPU/fp32 internal sidecar; the GPU node runs a one-off
builder and emits a **gzip JSONL bundle** that prod imports through Node (the sole
Mongo writer). No image bytes travel to an HTTP API, and the GPU is only used for
the bulk image embed.

- Builder: `embedding-service/src/embedding_service/builder.py`
  (`python -m embedding_service.builder`).
- Importer (library): `app/src/lib/server/services/embedding/bundleImport.ts`.
- Importer (CLI): `app/scripts/import-embedding-bundle.mjs` (raw `mongodb`, no `$lib`).

### Dtype decision

`dtype` is precision, not a model space, so it is **not** part of `model_key`
(`00-contracts.md` §2). Mixing precisions under one key silently perturbs cosine
rankings, so v1 fixes **fp32 everywhere** — the builder defaults to `--dtype fp32`
and prod runs `EMBEDDING_DTYPE=fp32`. `bf16` remains opt-in and, if enabled, needs
a full re-embed (`mode: "full"`) across both sides. `fp16` is rejected by config
(it returns NaN).

### End-to-end commands

```bash
# 0. On prod: pick the identity of the run (must match the Node registry)
MODEL_KEY=embeddinggemma-2_vis280_d768

# 1. Copy the image library to the GPU node (same filenames: stem = uploadDate)
rsync -a --info=progress2 ./images/ gpu-box:/data/biiig-image-build/images/

# 2. On the GPU node: build the bundle (CUDA torch; see embedding-service/BUILDER.md)
cd /data/biiig-image-build
python -m embedding_service.builder \
  --images ./images \
  --out ./embedding-bundle.jsonl.gz \
  --model-key "$MODEL_KEY" \
  --device cuda --dtype fp32 --batch-size 16

# 3. Copy the bundle back to prod
scp gpu-box:/data/biiig-image-build/embedding-bundle.jsonl.gz ./embedding-bundle.jsonl.gz

# 4. On prod: import. Node writes Mongo; idempotent, safe to re-run.
cd app
node scripts/import-embedding-bundle.mjs \
  --bundle ../embedding-bundle.jsonl.gz \
  --uri mongodb://127.0.0.1:27017 --db bib \
  --images-dir ./images --model-key "$MODEL_KEY"
```

After the import, run one incremental embedding job (`POST /api/embedding/jobs`
`{ "mode": "incremental" }`). The dirty rule (mtime/size) means the imported rows
are already clean and only genuinely new images are embedded.

### Large library (~100k images / ~200 GB): read-only mount, sharded + resumable

For the production library the images stay on prod and are mounted **read-only**
on the GPU box over the same VLAN - nothing is rsynced. Pick the mount that
matches what prod exports.

```bash
# Option A - prod exports the image dir over NFS; mount it on the GPU box.
#   prod: /etc/exports -> /srv/biiig/images  <gpu-ip>(ro,sync,no_subtree_check)
sudo mkdir -p /mnt/biiig-images
sudo mount -t nfs -o ro,soft,timeo=100 prod:/srv/biiig/images /mnt/biiig-images

# Option B - SSHFS over the VLAN.
mkdir -p /mnt/biiig-images
sshfs prod:/srv/biiig/images /mnt/biiig-images \
  -o ro,reconnect,ServerAliveInterval=15,ServerAliveCountMax=3
```

Both expose the same filenames (stem = `uploadDate`) the importer expects. The
mount must stay up for the whole (~5 h) build; `reconnect`/`soft` help, and a
dropped mount is recoverable: remount, then re-run the build to resume.

```bash
# 1. On the GPU box: resumable sharded build (~0.18 s/img; ~5 h for 100k).
cd embedding-service
uv run python -m embedding_service.builder \
  --images /mnt/biiig-images \
  --out-dir /data/biiig-image-build/bundles \
  --shard-size 5000 \
  --model-key embeddinggemma-2_vis280_d768 \
  --device cuda --dtype fp32 --batch-size 16

# 2. Interrupted (restart, dropped mount)? Remount and re-run the exact same
#    command: unchanged shards are reused, only missing/changed ones run. Force a
#    full rebuild with --fresh. Shards are content-addressed (sha256 of the
#    uploadDate), so images added or deleted on prod only invalidate the shard
#    that owns them - never the whole build.

# 3. Ship the out-dir to prod (~150 MB of gzip bundles).
scp -r gpu-box:/data/biiig-image-build/bundles ./embedding-bundles

# 4. On prod: import every shard in sorted order; Node writes Mongo.
cd app
node scripts/import-embedding-bundle.mjs \
  --bundle-dir ../embedding-bundles \
  --uri mongodb://127.0.0.1:27017 --db bib \
  --images-dir ./images --model-key embeddinggemma-2_vis280_d768
```

The importer validates every shard's manifest against the Node registry and
rejects cross-shard disagreement on `model_key`/`dim` before writing any row,
then prints per-shard lines and an aggregate count. Import is idempotent, and
`--bundle FILE` still imports a single non-sharded bundle. Node remains the sole
Mongo writer.

### GPU torch note

The committed `Dockerfile`/`uv.lock` is **CPU-only torch** (the `pytorch-cpu` index
in `pyproject.toml`). Do not change it for prod. The builder node installs CUDA
torch into its own venv — documented in `embedding-service/BUILDER.md`, not run
by any prod image. The GPU box here is a CMP 170HX (compute 8.0, bf16-capable,
CUDA 13.2); `--device cuda --dtype fp32` is the v1 default, with `--dtype auto`
resolving to bf16 there only if explicitly requested.

### Remote embedding API mode (capability split)

The same sidecar's stateless `/embed/images` and `/embed/texts` endpoints can
run on a remote GPU/CPU box and be called over the network instead of using the
offline bundle. This is convenient for small/medium libraries and ongoing
bursts, at the cost of sending image bytes over the link; for the initial
~100k-image build the bundle-and-import path above is still preferred (no
~200 GB image egress, and the builder is resumable).

On the remote box (CUDA torch installed in its own venv, see `BUILDER.md`):

```bash
EMBEDDING_INTERNAL_TOKEN=<long-random-token> \
  uv run uvicorn embedding_service.main:app --host 0.0.0.0 --port 8000
```

Put that behind TLS (nginx/Caddy) with an IP allowlist and do not expose
`/map/fit` (leave `MONGODB_URI` unset there). On prod set:

```bash
EMBEDDING_EMBED_URL=https://gpu-embed.example.com
EMBEDDING_EMBED_TOKEN=<same-long-random-token>
# EMBEDDING_MAP_URL / EMBEDDING_MAP_TOKEN stay pointed at the internal sidecar
```

Then prod's embedding job (manual `POST /api/embedding/jobs` or the
`embedding_incremental` maintenance task) sends image batches to the remote
GPU, while search text embedding and `/map/fit` continue to use the local
sidecar. For the initial build, use the builder+import path, then let the
normal incremental job run on CPU for new images.

### CPU incremental after a GPU bulk build: yes

Once the bundle is imported, the stored rows carry the real prod file
mtime/size, so the dirty rule marks them clean. An incremental embedding job
on the main server then only reads/stats existing rows, embeds genuinely new or
changed images with the CPU sidecar (fp32, same `model_key`), and skips the
rest. CPU incremental is fine: ~4.4 s/image measured on the dev box, and
text-query embedding is ~milliseconds. Keep builder and prod on `fp32` so
vectors remain interchangeable; switching to `bf16` requires a full re-embed.

### Notes

- Prod must have the **same image files** at import time: the importer stats the
  real file (`images/<filename>`) to record mtime/size, so an import into a box
  without the files fails those rows rather than writing a bogus fingerprint.
- Rows whose image is absent from `testimages` are skipped and reported as
  `missing`; a re-run only upserts, so interruptions are safe.
