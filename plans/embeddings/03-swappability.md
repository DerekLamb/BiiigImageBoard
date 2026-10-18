# Swappability: adding a second embedding model (SigLIP 2)

Requirement: adding a model must be an adapter + registry change, not a rewrite.
This lists exactly what changes and what does not.

## What changes

### 1. Python — one adapter + one registry line
- Add `embedding-service/src/embedding_service/models/siglip2.py` with a class
  extending `BaseEmbeddingAdapter` that implements:
  - `_load_model()` — load the SigLIP 2 weights (its own dtype/device policy).
  - `embed_texts(texts, task) -> np.ndarray` — L2-normalized, `dim` wide.
  - `embed_images(image_bytes) -> np.ndarray` — decode with PIL, L2-normalized.
  - `parse_model_key()` / descriptor — its own `model_key` shape and `dim`.
- Register the key pattern in `embedding_service/registry.py` so
  `EMBEDDING_MODELS` can include the new key. No other Python file changes:
  `/embed/*`, `/map/fit`, density, UMAP and HDBSCAN are model-agnostic (they
  operate on whatever vectors the adapter returns).

Task-prefix notes: SigLIP 2 text prompts differ from EmbeddingGemma 2. Keep that
inside the adapter's prompt table; the service contract still sends a semantic
`task` (`search`/`clustering`/`similarity`/`document`), never a raw prefix.

### 2. Node — one descriptor entry
- Add an entry to the descriptor table in
  `app/src/lib/server/services/embedding/modelRegistry.ts`:
  `{ modelKey, dim, visionTokens?, serviceUrl, prefix }`.
- Generalize `getEmbeddingModelDescriptor()` from the current
  EmbeddingGemma-specific regex to a table lookup (≈20 lines) so unknown keys
  are rejected and the new key resolves. This is the only registry edit.
- `RemoteEmbeddingModel`, `serviceClient.ts`, `fp16.ts`, `vectors.ts`,
  `vectorIndex.ts`, `searchService.ts`, `embeddingJob.ts`, `mapJob.ts`, the
  MongoDB models and every API route are already keyed by `model_key` + `dim`
  and need **no** changes.

### 3. Data (no code)
- Embeddings, map points/clusters/meta are namespaced by `model_key`; the second
  model writes its own rows. Nothing is mixed or migrated.
- Client passes `?modelKey=` (or omits it for the default). The model selector in
  the UI lists `GET /api/embedding/models`.

## What does NOT change
Storage schema, job runner, incremental/mtime logic, search ranking, map/UMAP
pipeline, density, cluster naming, all `/api/*` routes, auth, and the compose
topology. Nine of ten integration points are model-agnostic already.

## Deliberately deferred (out of POC scope)
- Side-by-side comparison tooling: linked selection across two maps, and a
  nearest-neighbor agreement score between models. The per-`model_key` storage
  makes this additive later (`GET /api/map?modelKey=A` vs `B`).
- Cross-model score fusion. Vectors from different models are never compared
  (spaces are incomparable); a fusion layer would need a learned mapping.

## Verification
The claim is "no changes outside the adapter + registry". A reviewer can verify
by grepping for the literal model name: it appears only in
`embedding-service/src/embedding_service/models/embeddinggemma2.py`, the Python
`registry.py` + `config.py` (default key), and the Node `modelRegistry.ts`.
Everything else switches on the `model_key` string.
