# Read-only AI analysis API

A separate, machine-only, **read-only** API for an AI model/agent to inspect the
image library, metadata, prompts, tags, groups, embeddings and media bytes.
It does not use user sessions/cookies and has no write endpoints.

## Security model (fail closed)

The whole `/api/ai/*` surface is **disabled unless both**:

- `AI_API_ENABLED=true` (also accepts `1`, `yes`, `on`), and
- `AI_API_TOKEN` is set to a secret of **at least 16 characters**.

If either is missing/short, every route answers `404` (indistinguishable from
an absent route). When enabled, requests need:

```http
Authorization: Bearer <AI_API_TOKEN>
```

(`X-AI-Token: <AI_API_TOKEN>` is also accepted.)

Other protections:

- Constant-time token comparison (SHA-256 + `timingSafeEqual`), no token in logs.
- Optional `AI_API_ALLOWED_IPS` comma-separated allowlist (checked against
  `getClientAddress()`; behind nginx configure adapter-node `ADDRESS_HEADER` if
  needed).
- Per-client-IP fixed-window rate limit, default 120 req/min
  (`AI_API_RATE_LIMIT_PER_MINUTE`, `0` disables).
- Every response carries `Cache-Control: no-store`, `X-Robots-Tag: noindex,
  nofollow`, `Referrer-Policy: no-referrer`.
- Media path is resolved from the database document (never the URL) and is
  confined to `images/`, `thumb/`, `preview/` after path normalization.
- No CORS headers; intended for server-to-server use, ideally over private
  networking/TLS with an IP allowlist.

Generate a token with `openssl rand -hex 32` and enable:

```bash
AI_API_ENABLED=true
AI_API_TOKEN=<openssl rand -hex 32>
# optional
AI_API_ALLOWED_IPS=10.0.0.5
AI_API_RATE_LIMIT_PER_MINUTE=120
```

## Endpoints (all `GET`)

| Endpoint | Purpose |
|----------|---------|
| `/api/ai` | Overview: image/video/tag/group counts, embedding coverage per model, map fit counts |
| `/api/ai/images` | Paginated image metadata/prompt listing |
| `/api/ai/images/[id]` | Full image doc + embedding availability + map points |
| `/api/ai/images/[id]/media` | Actual file bytes (`variant=original` default, `preview`, `thumb`) |
| `/api/ai/search?q=` | Semantic search over embeddings (503 if sidecar unavailable) |
| `/api/ai/tags` | All distinct tags |
| `/api/ai/groups` | All groups with child image ids |

### `/api/ai/images` query parameters

- `limit` 1–100 (default 24), `offset` 0–1,000,000 (default 0)
- `type=image|video`
- `tag=<tag>` / `notag=<tag>`
- `q=<substring>` over `originalName`, `tags`, `embPrompt.positive`
- `sort=newest|oldest` (default newest)

Each returned item includes:

```json
{
  "_id": "...",
  "originalName": "...",
  "tags": ["..."],
  "embPrompt": { "positive": ["..."], "negative": [], "metadata": [] },
  "media": {
    "original": "/api/ai/images/<id>/media",
    "preview": "/api/ai/images/<id>/media?variant=preview",
    "thumbnail": "/api/ai/images/<id>/media?variant=thumb"
  }
}
```

Example:

```bash
curl -s -H "Authorization: Bearer $AI_API_TOKEN" \
  "$BASE/api/ai/images?tag=portrait&limit=10" | jq

curl -s -H "Authorization: Bearer $AI_API_TOKEN" \
  "$BASE/api/ai/search?q=a%20lighthouse%20at%20night&limit=10" | jq

curl -s -H "Authorization: Bearer $AI_API_TOKEN" \
  "$BASE/api/ai/images/<id>/media?variant=preview" -o preview.webp
```

## Implementation

- Gate/config/rate limiter: `app/src/lib/server/services/ai/aiApi.ts`
- Routes: `app/src/routes/api/ai/**`
- Tests: `app/src/lib/server/services/ai/__tests__/aiApi.test.ts`
