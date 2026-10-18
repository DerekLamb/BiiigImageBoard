# Embeddings feature — guided user test gates

Admin-owned. Defines the human checkpoints for the embeddings POC. Automated
tests gate each phase; these gates gate *acceptance*.

## Gate map

| Gate | When | Environment | Interface | Purpose |
|------|------|-------------|-----------|---------|
| G1 | after Phase 4 (backend + APIs) | local dev stack, 37-image set | curl / runbook + JSON | Prove the real CPU pipeline end-to-end without UI |
| G2 | after Phase 5 (frontend) | local dev stack | browser | Click-through: similar panel, search box, map overlays, model selector |
| G3 | after remote deploy | production server, real library (10k–50k) | browser | M1/M2/M3 acceptance on real data |

G1 is the first guided test and can run as soon as Phase 4's automated tests are
green. G3 is the "real library" acceptance ("a lighthouse at night").

## G1 runbook (finalized after Phase 4 review)

Bring up the stack (CPU-only, local):

```bash
# 1. Mongo on :27017
docker compose -f dev/docker-compose.yml up -d biiig-image-db

# 2. Python sidecar on 127.0.0.1:8001 (loopback only), with a dev token
EMBEDDING_INTERNAL_TOKEN=dev-embedding-token ENABLE_EMBEDDING_SERVICE=1 bash dev/harness/up.sh
#    first run downloads ~1.5 GB of weights into the embedding-service cache volume

# 3. App (app/.env must set EMBEDDING_SERVICE_URL + EMBEDDING_INTERNAL_TOKEN)
cd app && npm run dev   # https://localhost:5173, login admin@example.com / admin1234
```

Guided checks (exact endpoints per `00-contracts.md`):

0. **Seed the dev library** (fresh Mongo volume only): log in as admin, then
   `POST /api/recovery {}` to import the 37 files from `app/images/` and build
   thumbnails, then `POST /api/process {action:"start"}` to extract
   `embPrompt`/`dhash` (cluster naming reads `embPrompt.positive`). Poll
   `GET /api/process` until idle.
1. `GET /api/embedding/models` → one model, `dim: 768`.
2. `POST /api/embedding/jobs` `{mode:"incremental"}` → `{jobId}`; poll
   `GET /api/embedding/jobs/{jobId}` until `completed`. Expect every image
   embedded, `failed: 0`.
3. Re-run `POST /api/embedding/jobs` `{mode:"incremental"}` → `embedded: 0`.
4. `GET /api/search/semantic?q=<description>` → ranked results; open a couple of
   returned thumbnails and judge relevance by eye.
5. `GET /api/images/{id}/similar` → nearest neighbors for a known image; judge
   by eye.
6. `POST /api/map/jobs` `{mode:"refit"}`; poll to completion;
   `GET /api/map?modelKey=...` → points with `clusterId`, `density`,
   `isNoise`; `GET /api/map/clusters` → named clusters + covers.
7. `POST /api/map/jobs` `{mode:"place"}` after adding one image → the new image
   appears without a full refit.

Pass criteria: steps 2/3 prove M1 incrementality; step 4 is the M2 relevance
spot-check; steps 6/7 prove M3. Record raw JSON + screenshots (dev-harness) as
evidence.

## G1 results (executed, local, 2026-10-17)

Environment: Mongo 27017, sidecar on 127.0.0.1:**8002** (8001 is ComfyUI),
app https://localhost:5173, CPU-only, 32 unique images seeded from `app/images`.

| Check | Result |
|-------|--------|
| `GET /api/embedding/models` | 1 model, dim 768, real prefixes |
| Embed job (incremental) | **32/32 embedded, 0 failed**, ~4.4 s/img CPU |
| Re-run incremental | **embedded 0, skipped 32** (M1) |
| Semantic self-retrieval (query = image's own prompt) | source image ranked **#1** |
| Queries "anime girl" / "portrait" | ranked, finite scores (M2 spot-check) |
| Similar images | 5 neighbours, self excluded, scores 0.78–0.84 |
| Map refit | 32 points, 2 clusters, density 0.155–0.310, 4 covers/cluster |
| Cluster naming | `hair breasts quality` (prompt-less group falls back) |
| Map place (deleted 1 point, re-placed) | 1 point placed, counts consistent (M3) |

### Bugs found by the guided run (all fixed + regression-tested)
1. **Client timeout 30 s** < CPU first-load + vision encoding → job failed
   immediately. Now `EMBEDDING_REQUEST_TIMEOUT_MS`, default 600 s.
2. **Cluster naming read `embPrompt.positive` as a string**; it is a
   `string[]`, so every prompt was skipped and labels fell back to `Group N`.
   Fixed + `test_mongo_map_store_reads_array_prompts`.
3. **Stopwords** (`the`) leaked into labels. Added a small stopword filter.
4. **`meta.pointCount` drift on place** (33 for 32 points) because counts were
   accumulated as deltas; a retry/interruption double-counts. Place now
   recomputes counts from the stored points + regression test.

### Environment note
Dev sidecar host port is now `${EMBEDDING_HOST_PORT:-8001}` because 8001 is
occupied by ComfyUI on this machine; G1 used 8002.

## G2 results (executed, local browser, 2026-10-17)

Driver: `dev/harness/drive.mjs` with `dev/harness/scenarios/g2-{desktop,mobile,similar}.json`;
admin reviewed the PNGs directly. **All steps OK; no console, page, request, or HTTP
errors in any run.**

| Surface | Result |
|---------|--------|
| `/map` default | canvas 32 points; toolbar (Colour/Show noise/+/−/Fit); stats `32 points · 2 clusters · 0 noise`; cluster sidebar with labels + 4 covers each |
| `/map` color modes | switching to Density recolors all points |
| `/map` zoom | zoom-in enlarges points, thumbnails drawn on canvas past ~2.5× fit |
| `/search?q=portrait` | 24 ranked cards, scores 0.660…0.634, relevance good; card opens its post |
| post detail | Similar images strip: 10 thumbnails, scores 0.858…0.774, model selector `embeddinggemma-2_vis280_d768 · 768d` |
| mobile 390×844 | map controls wrap, canvas ~360px, clusters stack below; search usable; nav menu lists Search + Map |

### Finding fixed during G2
- `/search` ignored `?q=`, so search URLs were not shareable and a direct link
  rendered an empty page. Now the query prefills and runs on load, and the URL
  is kept in sync on submit.

### Known limits (accepted for POC, tracked for G3)
- ~50k visible points in one canvas frame will need LOD/clustering.
- `include=meta` at 50k is ~7–8 MB JSON + batched image lookups.
- Mobile model-selector label truncates (cosmetic).

## Open decisions for the user

1. **Where does G1 run?** DECIDED: local (37-image dev set, CPU). G3 is the
   remote real-library acceptance.
2. **Who drives?** DECIDED: admin executes the runbook and captures JSON +
   screenshots; user reviews artifacts.
3. **Dev library seeding:** DECIDED: `POST /api/recovery` + `POST /api/process`
   on a fresh volume (step 0 above).

## Findings to address during integration

- `/api/recovery` (`app/src/routes/api/recovery/+server.ts`) is a mutating
  endpoint with no `locals.user` check. Pre-existing, unrelated to embeddings;
  proposed fix: require an authenticated admin like `/api/process` does.
