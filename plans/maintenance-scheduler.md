# Maintenance scheduler / job firing

The app has one generic maintenance runner, `MaintenanceScheduler`
(`app/src/lib/server/services/maintenance/`), wired from `hooks.server.ts`.
It replaces ad-hoc triggers (only upload/config for image processing, a lone
timer for trash purge, API-only embedding/map jobs) with one registry of tasks,
durable run records and both manual and scheduled firing.

## Tasks

| Task | What it does | Default schedule |
|------|--------------|------------------|
| `trash_purge` | Permanently remove trashed images older than `TRASH_RETENTION_DAYS` | 24h (`TRASH_PURGE_INTERVAL_HOURS`) |
| `image_processing` | Backfill missing thumbnails, extracted prompts and dHashes | manual only (`IMAGE_PROCESSING_INTERVAL_MINUTES=0`) |
| `video_processing` | Backfill missing video thumbnails (separate queue from images) | manual only (`VIDEO_PROCESSING_INTERVAL_MINUTES=0`) |
| `embedding_incremental` | Incremental embedding for `EMBEDDING_DEFAULT_MODEL` (dirty rule: missing row or changed mtime/size) | manual only (`EMBEDDING_INCREMENTAL_INTERVAL_MINUTES=0`) |
| `map_place` | Place newly embedded images onto the existing map without a refit | manual only (`MAP_PLACE_INTERVAL_MINUTES=0`) |

Heavy tasks are opt-in by interval so a fresh deployment cannot accidentally
start a large CPU scan. Set the interval env var to a positive number of minutes
to enable a task. The scheduler ticks every 60s and defers the first tick 60s
after boot (matching the old trash-purge startup delay). Setting an interval to
`0`/unset keeps manual-only behaviour.

## API

- `GET /api/maintenance` (any logged-in user): task definitions, current
  schedule, `running` state, last run, and the 50 most recent run records.
- `POST /api/maintenance/[task]/run` (admin): fire a task immediately. Returns
  HTTP 202 with `{ runId, run }` and runs asynchronously; poll the GET endpoint
  for completion.

## Semantics

- **Durable runs**: each fire inserts a `maintenanceRuns` doc (`task`, `trigger:
  manual|schedule|boot`, `status: running|completed|failed|skipped`, timestamps,
  `error`, `result`). Indexed by `{ task, startedAt }` and `{ status }`.
- **No overlap**: an in-process lock rejects a second manual fire with HTTP 409
  (`MaintenanceRunConflictError`); scheduled ticks skip tasks that are running.
  The underlying embedding/map/image runners have their own guards too.
- **Restart safety**: on start, stale `running` maintenance rows are marked
  `failed` ("Interrupted by server restart"). Tasks are idempotent, so the next
  trigger simply runs again. Embedding/map jobs still resume through their own
  `findResumable()` bootstraps.
- **Skipped**: a task that finds its underlying worker busy / unconfigured
  (e.g. `map_place` with no fitted map, or an embedding job already running)
  finishes as `skipped` with a `reason` instead of failing.
- **Failures** are recorded on the run as `failed` with `error`; scheduled fires
  never produce unhandled promise rejections.

`bootstrapTrashPurge()` remains in `trashPurge.ts` for its existing unit test,
but `hooks.server.ts` now starts trash purging through the scheduler so there is
only one timer.
