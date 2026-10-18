# embedding-service

Internal CPU-only FastAPI sidecar for BiiigImageBoard embeddings.

This project is pinned to Python 3.12 because the CPU-only PyTorch wheels used by the service must run on 3.12.

The service refuses to start unless `EMBEDDING_INTERNAL_TOKEN` is set. Every
request must send it as the `X-Internal-Token` header. There is no default
token; this is deliberate so an unconfigured deployment fails closed rather
than running with a known credential.

Local dev:

```bash
cd embedding-service
EMBEDDING_INTERNAL_TOKEN=dev-embedding-token uv run uvicorn embedding_service.main:app --host 127.0.0.1 --port 8001
```

Real CPU smoke check (downloads ~1.5 GB of weights on first run):

```bash
EMBEDDING_INTERNAL_TOKEN=dev-embedding-token uv run pytest   # fake-model unit tests
```

## Map fit (`POST /map/fit`)

Per-model 2D placement + clustering. `mode: "refit"` reads every vector for the
`model_key` from Mongo and fits two UMAP reducers (2D for display, `cluster_dim`
for clustering, both cosine), runs HDBSCAN on the cluster space (noise kept as
`cluster_id = -1`), computes density as the mean cosine distance to the k nearest
neighbours in the full embedding space, names clusters by deterministic TF-IDF
over each image's `embPrompt.positive`, and persists the fitted reducers and
cluster descriptors to `EMBEDDING_CACHE_DIR/umap/{model_key}.pkl`. `mode:
"place"` loads that pickle (HTTP 409 if absent) and projects only `new_images`.

Mongo access is read-only and configured by `MONGODB_URI`, `MONGODB_DB` (default
`bib`), `EMBEDDINGS_COLLECTION` (default `embeddings`) and `IMAGES_COLLECTION`
(default `testimages`, used for cluster naming prompts). No ports are published;
the sidecar is reachable only on the compose network.

The Docker image runs CPU-only torch from the PyTorch CPU index; see the
`[[tool.uv.index]]` / `[tool.uv.sources]` pins in `pyproject.toml`.
