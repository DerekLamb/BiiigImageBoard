# Embedding job manual smoke test

Optional, manual only. Tests never call the real Python embedding service; run
this against a dev deployment where `embedding-service` is up and
`EMBEDDING_INTERNAL_TOKEN` is set for both Node and the sidecar.

All endpoints require an authenticated session; mutations require the admin
role. The examples below use an admin session cookie (`-b cookies.txt`).

```bash
cd app
BASE=http://localhost:3000

# 1. List models the registry exposes
curl -s -b cookies.txt "$BASE/api/embedding/models" | jq

# 2. Kick off an incremental embedding job
JOB=$(curl -s -b cookies.txt -X POST "$BASE/api/embedding/jobs" \
  -H 'Content-Type: application/json' \
  -d '{"mode":"incremental"}' | jq -r .jobId)
echo "job: $JOB"

# 3. Poll progress until status is terminal
watch -n 2 "curl -s -b cookies.txt '$BASE/api/embedding/jobs/$JOB' | jq '.job | {status,cursor,processed,total,failed,stats,error}'"

# 4. Re-run incrementally: embedded should be 0 once everything is clean
curl -s -b cookies.txt -X POST "$BASE/api/embedding/jobs" \
  -H 'Content-Type: application/json' -d '{"mode":"incremental"}' | jq

# 5. Force a full re-embed (admin)
curl -s -b cookies.txt -X POST "$BASE/api/embedding/jobs" \
  -H 'Content-Type: application/json' -d '{"mode":"full"}' | jq

# 6. Cancel a running job (admin, cooperative - stops at the next batch)
curl -s -b cookies.txt -X POST "$BASE/api/embedding/jobs/$JOB/cancel" | jq
```

`GET /api/embedding/jobs` lists recent jobs. If the service is down, the job
fails with `status: "failed"` and a clear `error`; no restart is needed once the
sidecar is back - start a new job (or let `resumeInterruptedJobs()` pick up a job
that was left `running` by a crash).

## Semantic search + similar images

Read-side search over the stored fp16 vectors. `modelKey` defaults to
`EMBEDDING_DEFAULT_MODEL` (fallback `embeddinggemma-2_vis280_d768`); unknown keys
return HTTP 400 and a down sidecar returns HTTP 502/503. Results are
`{ imageId, score, image }`, ranked by cosine similarity.

```bash
cd app
BASE=http://localhost:3000

# 1. Semantic text search (uses the model's 'search' task prefix service-side)
curl -s -b cookies.txt \
  "$BASE/api/search/semantic?q=lighthouse%20at%20night&limit=20" | jq

# 2. Page through results (offset <= 1000, limit <= 100)
curl -s -b cookies.txt \
  "$BASE/api/search/semantic?q=lighthouse%20at%20night&limit=20&offset=20" | jq

# 3. Similar images for a given image id (self excluded), explicit model
curl -s -b cookies.txt \
  "$BASE/api/images/REPLACE_WITH_IMAGE_ID/similar?modelKey=embeddinggemma-2_vis280_d768&limit=12" | jq

# 4. Validation failures return 400; a down sidecar returns 502/503
curl -s -o /dev/null -w '%{http_code}\n' -b cookies.txt "$BASE/api/search/semantic?q="
curl -s -o /dev/null -w '%{http_code}\n' -b cookies.txt "$BASE/api/search/semantic?q=x&modelKey=nope"
curl -s -o /dev/null -w '%{http_code}\n' -b cookies.txt "$BASE/api/search/semantic?q=x&limit=0"
```

The in-memory vector index is cached per `modelKey` in the Node process and
rebuilt automatically when the model's row count or newest `updatedAt` changes
(see `vectorIndex.ts`).
