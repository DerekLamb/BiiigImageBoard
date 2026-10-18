# Embeddings feature — build plan

Contracts: `00-contracts.md` (frozen). Admin orchestrates; writers implement.

## Phases

| # | Phase | Owner | Depends on | Status |
|---|-------|-------|-----------|--------|
| 0 | Recon + contracts | admin | — | done |
| 1 | Model layer (Python sidecar + Node interface/registry/fp16) | worker | 0 | done |
| 2 | Indexing + storage (embeddings/jobs collections, incremental job, resume) | worker | 1 | done |
| 3 | Search (similar + semantic APIs, brute-force cosine) | worker | 2 | done |
| 4 | Map + analytics (UMAP/HDBSCAN/density/naming, per-model, place/refit) | worker | 2 | done |
| G1 | Guided acceptance test (local, real CPU pipeline) | admin | 1-4 | done |
| 5 | Frontend (similar panel, search box, map explorer, model selector) | worker | 3,4 | done |
| G2 | Guided UI test (local browser) | dev-harness + admin | 5 | done |
| 6 | Review + integration + swappability doc | admin + code-quality | 1-5 | done |
| G3 | Remote acceptance (real library, CPU prod) | admin + operator | deploy | pending |

## Milestones
- **M1**: all images embedded; re-run embeds only new/changed; similar-images API works.
- **M2**: semantic text search returns relevant top results on the remote library.
- **M3**: map shows clusters, noise, density; incremental placement without refit.
- **Swappability**: short doc: what a SigLIP 2 adapter requires (Python class + one registry entry).

## Decisions locked
- CPU-only inference; Docker-portable; Python sidecar internal-network only.
- `model_key = embeddinggemma-2_vis{N}_d{D}`; dtype excluded.
- Image-pixel embedding is the POC priority.
- Separate Mongo collections: embeddings, jobs, mapPoints, mapClusters, mapMeta.
- Node is the sole Mongo writer; Python reads for map math.
- No metadata-strip conversion; reuse existing `embPrompt` for cluster naming.

## Deferred (documented, not built)
- Frontend routing/nav (later stage).
- SigLIP 2 adapter + side-by-side comparison.
- Aesthetic scoring; video/audio embedding.
- Interleaved image+prompt embedding.
