# Deployment topology: external API + GPU initial build

Question from the operator: can the Python embedding endpoint live as an external
API, and can a GPU node (like this box) run the *initial* bulk embedding build?
This doc frames the workloads, the options, and a recommendation. Nothing here is
implemented yet.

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

Bundle format (portable, versioned):
```
manifest.json   # model_key, dim, model_name, revision, vis_tokens, dtype, created_at, count, policy
vectors.f16.bin # concatenated fp16 rows, dim*2 bytes each
rows.jsonl      # {imageId, sourceMtimeMs, sourceSize, sourceHash?} aligned to rows
```
gzip the directory; importer validates `manifest.model_key/dim` against the Node
registry before writing, then bumps the search-index version.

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

## Security for an external API
- TLS via the existing nginx; token auth (rotate), preferably HMAC-signed bodies.
- IP allowlist to the prod app; rate limit; strict request-size caps; no Mongo
  credentials in the external service.
- Never expose `/map/fit` or Mongo externally.
- The current single shared token is fine for an internal network; for a public
  endpoint prefer per-client tokens + mTLS or signed requests.

## GPU build notes
- This box: CMP 170HX, compute 8.0, bf16 supported, CUDA 13.2 — the adapter picks
  bf16 automatically (`torch.cuda.is_bf16_supported()`).
- `model_key` excludes dtype by design, so GPU-bf16 and CPU-fp32 vectors share a
  space. Difference is small but nonzero; keep the *initial build* and the
  *incremental* runs consistent where practical.
- The builder needs a CUDA torch install; the committed Dockerfile/uv lock is
  CPU-only. Use a separate builder profile/env rather than changing the prod
  image (keep prod portable).
- The builder needs image access: rsync the library to the GPU node, or mount the
  same volume. It must apply the identical dirty rule (mtime/size) so imports
  line up with incremental runs.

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
