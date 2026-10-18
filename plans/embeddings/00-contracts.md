# Embeddings feature — frozen contracts (v1)

Admin-owned. Every writer agent must conform to this file. If a contract is
wrong, stop and escalate to the admin; do not silently diverge.

Scope: backend + service + APIs for the embedding POC. Frontend routing/nav is a
later stage.

## 1. Runtime split

- **Node (SvelteKit)** owns: MongoDB writes, job records, incremental diffing,
  vector storage, search ranking, HTTP APIs.
- **Python sidecar** owns: all model loading, tokenization, dtype policy, image
  decoding, UMAP/HDBSCAN/density math, cluster naming. It is stateless except
  for a cache dir holding fitted UMAP models.
- Python is **read-only** against Mongo (for map fits) and is the **only**
  holder of torch/sentence-transformers. Node never imports Python.
- No published port for the Python service. It is reachable only on the compose
  network (`biiig-image-net`) and requires `EMBEDDING_INTERNAL_TOKEN`.

## 2. Model identity

`model_key = embeddinggemma-2_vis{visionTokens}_d{dim}`

- Default: `embeddinggemma-2_vis280_d768`.
- `dtype` is **not** part of the key (bf16 vs fp32 is precision, not a space).
- Vectors from different `model_key`s are never compared or co-stored.

## 3. Python service HTTP contract

Base: `http://embedding-service:8000` (compose) / `http://127.0.0.1:8001` (dev).
All requests require header `X-Internal-Token: $EMBEDDING_INTERNAL_TOKEN`.
Errors: HTTP 4xx/5xx with `{"detail": "<message>"}`.

### `GET /health`
```json
{ "ok": true, "models": [ { "model_key": "embeddinggemma-2_vis280_d768", "dim": 768, "modalities": ["text","image"] } ] }
```

### `POST /embed/images`
```json
{ "model_key": "embeddinggemma-2_vis280_d768",
  "images": [ { "id": "<imageId>", "data_b64": "<base64 of original file bytes>" } ] }
```
Response:
```json
{ "model_key": "...", "dim": 768, "count": 1,
  "vectors_fp16_b64": ["<base64 little-endian float16, length dim*2>"] }
```
Order matches input. Vectors are L2-normalized. NaN/Inf is a 500 error.

### `POST /embed/texts`
```json
{ "model_key": "...", "task": "search|clustering|similarity|document", "texts": ["..."] }
```
Same response shape. Task → prefix is resolved service-side from the model's
prompt table. Never send a prefix in `texts`.

### `POST /map/fit`
```json
{ "model_key": "...", "mode": "refit|place",
  "params": { "n_neighbors": 15, "min_dist": 0.1, "cluster_dim": 8,
              "min_cluster_size": 15, "density_k": 10, "seed": 42 },
  "new_images": [ { "id": "<imageId>", "vector_fp16_b64": "..." } ] }
```
- `refit`: Python reads all vectors for `model_key` from Mongo, fits 2D UMAP +
  8D UMAP, HDBSCAN on 8D, density in full dim, names clusters TF-IDF over
  `embPrompt.positive`, persists UMAP models, returns everything.
- `place`: load persisted UMAP models for `model_key`, transform only
  `new_images`, assign cluster by nearest cluster centroid in 8D, compute
  density against the full stored set, return only the new points. Fails with
  HTTP 409 if no fitted model exists.
- Response:
```json
{ "model_key": "...", "mode": "refit", "fitted_at": "ISO",
  "points": [ { "image_id": "...", "x": 0.0, "y": 0.0, "cluster_id": 3, "density": 0.21, "is_noise": false } ],
  "clusters": [ { "cluster_id": 3, "label": "lighthouse night", "terms": ["lighthouse","night"], "size": 42,
                  "centroid": [ ... ], "cover_image_ids": ["...","..."] } ],
  "meta": { "point_count": 0, "cluster_count": 0, "noise_count": 0, "params": { } } }
```

DB access for `/map/fit` is via env: `MONGODB_URI`, `MONGODB_DB=bib`,
`EMBEDDINGS_COLLECTION=embeddings`. It reads, never writes.

## 4. Node interfaces

### Embedding model (swappability surface)
`app/src/lib/server/services/embedding/`
- `types.ts`
```ts
export type EmbeddingTask = 'search' | 'clustering' | 'similarity' | 'document';
export interface EmbeddingModelDescriptor {
  modelKey: string; dim: number; visionTokens: number;
  serviceUrl: string; description?: string;
  prefix: Record<EmbeddingTask, string>;
}
export interface EmbeddingModel {
  descriptor: EmbeddingModelDescriptor;
  embedImages(images: { id: string; data: Buffer }[]): Promise<Float32Array[]>;
  embedTexts(texts: string[], task: EmbeddingTask): Promise<Float32Array[]>;
}
```
- `modelRegistry.ts`: descriptors keyed by `model_key`; `getEmbeddingModel(key)`,
  `listEmbeddingModels()`, `DEFAULT_MODEL_KEY` (env `EMBEDDING_DEFAULT_MODEL`,
  fallback `embeddinggemma-2_vis280_d768`).
- `remoteEmbeddingModel.ts`: single generic HTTP adapter; no model-specific logic.
- `fp16.ts`: `decodeFp16(Buffer): Float32Array`, `encodeFp16(Float32Array): Buffer`.
- `vectors.ts`: `l2normalize`, `assertFinite`, `cosineTopK(query, matrix, k)`.
- `serviceClient.ts`: token header, base64 encode/decode, timeout, error mapping.

Adding SigLIP 2 = new Python model class + one registry descriptor.

### Storage
`app/src/lib/server/models/embeddingModel.ts`
```ts
export interface EmbeddingDoc {
  _id: ObjectId; imageId: string; modelKey: string; dim: number;
  vector: Binary;            // float16 LE, length dim*2
  sourceMtimeMs: number; sourceSize: number; sourceHash?: string;
  updatedAt: string;
}
```
Indexes: unique `{imageId:1, modelKey:1}`, `{modelKey:1}`.
API: `upsertMany`, `getByImageId(imageId, modelKey)`, `getAllForModel(modelKey)`,
`countForModel`, `deleteForImage`, `deleteForModel`.

`app/src/lib/server/models/jobModel.ts`
```ts
export interface JobDoc {
  _id: ObjectId; type: 'embedding' | 'map'; modelKey: string;
  status: 'pending'|'running'|'completed'|'failed'|'cancelled';
  cursor: number; cursorId?: string; processed: number; total: number; failed: number;
  error?: string; params?: Record<string, unknown>; stats?: Record<string, unknown>;
  createdAt: string; updatedAt: string; startedAt?: string; completedAt?: string;
}
```
API: `createJob`, `getJob`, `updateJob`, `listJobs`, `findResumable`.

`app/src/lib/server/models/mapModel.ts` — collections `mapMeta`, `mapPoints`, `mapClusters`.
```ts
MapMeta   { _id: string /* modelKey */, modelKey, dim, fittedAt, params, pointCount, clusterCount, noiseCount }
MapPoint  { _id: ObjectId, modelKey, imageId, x, y, clusterId, density, isNoise, updatedAt }
MapCluster{ _id: ObjectId, modelKey, clusterId, label, terms: string[], size, centroid: number[], coverImageIds: string[], updatedAt }
```
Uniques: `mapPoints {modelKey,imageId}`, `mapClusters {modelKey,clusterId}`.

### HTTP APIs (Node)
- `GET /api/embedding/models` → `{ models: [EmbeddingModelDescriptor] }`
- `POST /api/embedding/jobs` (admin) `{ modelKey?, mode: 'incremental'|'full', limit? }` → `{ jobId }`
- `GET /api/embedding/jobs` → `{ jobs: JobDoc[] }`
- `GET /api/embedding/jobs/[id]` → `{ job }`
- `POST /api/embedding/jobs/[id]/cancel` (admin) → `{ job }`
- `GET /api/search/semantic?q=&modelKey=&limit=&offset=` → `{ modelKey, query, results: [{ imageId, score, image }] }`
- `GET /api/images/[id]/similar?modelKey=&limit=` → `{ modelKey, imageId, results: [{ imageId, score, image }] }`
- `GET /api/map?modelKey=` → `{ meta, clusters, points }`
- `GET /api/map/clusters?modelKey=` → `{ clusters }`
- `POST /api/map/jobs` (admin) `{ modelKey, mode: 'refit'|'place', params? }` → `{ jobId }`

Auth: same pattern as existing routes (`locals.user`; admin via `isAdmin`).

## 5. Job semantics

- Embedding job is resumable: `cursorId` is the last embedded image `_id` and
  the runner pages `type:'image'` by `_id > cursorId` (stable under insertions
  and deletions); `cursor`/`processed` are counters for progress display. On
  restart `findResumable()` re-claims `running` jobs and continues.
- A batch is 8 images (configurable). Progress (`processed/total/failed`) is
  written every batch; a failure on one image increments `failed` and continues.
- Image is "dirty" if no embedding row for `modelKey`, or file `mtimeMs`/`size`
  differ from the stored row. `mode:'full'` ignores the skip and re-embeds all.
- Only one job per `(type, modelKey)` runs at a time (in-process lock +
  `status:'running'` check).

## 6. Config / env

Node: `EMBEDDING_SERVICE_URL`, `EMBEDDING_INTERNAL_TOKEN`,
`EMBEDDING_DEFAULT_MODEL`, `EMBEDDING_BATCH_SIZE` (default 8).
Python: `EMBEDDING_INTERNAL_TOKEN`, `EMBEDDING_CACHE_DIR` (default `/data`),
`MONGODB_URI`, `MONGODB_DB`, `EMBEDDINGS_COLLECTION`, `EMBEDDING_MODELS`
(optional override), `HF_HOME` (model cache volume).

## 7. Non-negotiables
- bf16 if `torch.cuda.is_bf16_supported()` else fp32. **Never fp16.**
- Audio encoder disabled; vision loaded (text+image only).
- Vectors stored fp16 on disk, decoded to f32 for ranking.
- Every embed response is L2-normalized; a NaN/Inf check runs before return.
