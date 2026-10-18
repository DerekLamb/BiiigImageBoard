# Embeddings frontend (G2)

Phase 5 of `01-plan.md`. The map **is** the embedding-space explorer: an
interactive 2D UMAP projection of the library, plus semantic search and a
similar-images panel on each post. No new npm dependencies.

## Routes and components

| Path | Kind | Purpose |
|------|------|---------|
| `src/routes/map/+page.server.ts` | page | auth redirect to `/login` (same pattern as `/posts`, `/review`) |
| `src/routes/map/+page.svelte` | page | header + `EmbeddingModelSelect` + `EmbeddingMap` |
| `src/routes/search/+page.server.ts` | page | auth redirect |
| `src/routes/search/+page.svelte` | page | search box, ranked thumbnail grid, score badges, load-more |
| `src/lib/svelteComponents/embeddingMap.svelte` | component | canvas map: zoom/pan/fit, colour modes, noise toggle, thumbnails, hover tooltip, cluster sidebar |
| `src/lib/svelteComponents/similarImagesPanel.svelte` | component | neighbours for a post (mounted in `posts/[slug]/+page.svelte`) |
| `src/lib/svelteComponents/embeddingModelSelect.svelte` | component | `GET /api/embedding/models` → `<select>`, writes the store |
| `src/lib/stores/embeddingStore.ts` | store | persisted `model_key` + `embeddingQuery()` helper |
| `src/lib/mapView.ts` | module | pure geometry/colour helpers (unit-tested) |
| `src/lib/navigation.svelte` | nav | added `Search` and `Map` links |

`EmbeddingMap` fetches `GET /api/map?modelKey=&include=meta` itself and owns its
loading/error/unfitted states. `Search`, `SimilarImagesPanel` and `EmbeddingMap`
all read `$embeddingModelKey`; the selector resolves it once the model list
arrives and persists the choice in `localStorage` (`embeddingModelKey`), falling
back to `embeddinggemma-2_vis280_d768` if that call fails.

## Map behaviour

- **Canvas** is sized from a `ResizeObserver` on its wrapper and drawn at
  `devicePixelRatio`, so it stays sharp on retina and after rotation.
- **Zoom/pan**: wheel zooms at the cursor (`zoomAtCursor`), drag pans, `+`/`−`
  zoom about the centre, `Fit` re-fits to bounds (also run after every load).
  Touch is pointer-event based: one finger pans, two-finger pinch zooms.
- **Zoom bounds** are relative to the fitted scale (`baseScale / 16` …
  `baseScale × 256`). UMAP world units are arbitrary (this library fits at
  ≈200 px/unit), so absolute clamps would silently block zooming.
- **Colour modes**: `cluster` (golden-angle categorical), `density` (blue→red
  over the observed range), `date` (indigo→orange over `uploadDate`),
  `checkpoint` (categorical over distinct `checkpoint` values, `unknown` grey).
- **Noise** is drawn hollow at 0.6 alpha and can be hidden; with the current
  32-image library `noiseCount` is 0, so the toggle was only checked manually.
- **Thumbnails** are drawn under the points once the view is ≥ 2.5× the fit
  scale, for the visible subset only, densest first, hard-capped at 150
  (`THUMBNAIL_ZOOM_FACTOR`, `MAX_THUMBNAILS`). Loaded images are cached by path;
  failures are remembered so they are not retried every frame.
- **Interaction**: hover hit-tests the nearest point within 9 px and shows a
  tooltip (cluster label, density, date, checkpoint, LoRAs); click opens
  `/posts/{uploadDate}`. Points without a known `uploadDate` are not clickable
  (the tooltip says so).
- **Sidebar**: cluster list with label, size and up to four cover thumbnails;
  clicking highlights that cluster (others dim to 0.12 alpha) and clicking again
  clears it. Checkpoint legend appears in checkpoint mode.
- Below 900 px the sidebar stacks under the canvas.

## `include=meta` overlay computation

`GET /api/map?include=meta` (additive; the default shape is unchanged) joins
each point with its image row via `createPointMetaLoader` in
`src/lib/server/services/embedding/mapPointMeta.ts`:

- ids are de-duplicated and looked up in batches of 100 through
  `ImageModel.getImagesByIds`, so a large map never builds one giant `$in`;
- `checkpoint` is the first line matching `^(Model|Checkpoint):` and `loras` are
  every `^Lora:` line in `embPrompt.metadata` (case-insensitive, trimmed);
- points whose image row is gone serialise as `null`/`[]`.

Response fields per point: `uploadDate`, `checkpoint`, `loras`, **and
`thumbnailPath`**. `thumbnailPath` was not in the phase-E field list but is
required by the thumbnail overlay and by the cluster cover thumbnails (the
sidebar resolves `coverImageIds` through the same join); it is additive, same
code path, same privacy envelope as the other fields.

## Known limits

- **Thumbnails**: capped at 150 concurrent draws; only at ≥ 2.5× fit zoom, so a
  zoomed-out 50k map draws points only.
- **Payload**: `include=meta` returns one object per point (~150 B). At 50k
  points that is roughly 7–8 MB of JSON plus a `getImagesByIds` pass in batches
  of 100 (500 queries). Acceptable for the POC; the long-term fix is a
  server-side per-point projection or a binary/columnar payload, not a client
  change.
- **Drawing** is per-point `arc()` calls for the visible subset; 50k visible
  points in one frame will be slow. Zooming in (or a future binned/WebGL
  renderer) is the mitigation.
- **Semantic search always returns the top-k**, even for nonsense queries, so
  the "No results" state only appears when nothing is embedded for the model.
  Relevance is a human judgement (G1 step 4 / G3).
- The map loads with the default model for one tick if the model selector has
  not resolved yet; the map shows its loading state until then.
- No URL state: colour mode, selection and search query are not deep-linkable.

## G2 click-through script

Local stack: Mongo `:27017`, sidecar `127.0.0.1:8002`, app
`https://localhost:5173`, login `admin@example.com / admin1234`.

1. **Nav** — `Search` and `Map` appear in the navbar (and mobile menu) between
   `By Date` and `Review`.
2. **Map** — open `/map`: canvas renders 32 points, stats `32 points · 2
   clusters · 0 noise`, sidebar lists `hair breasts quality (28)` and `Group 1
   (4)` with cover thumbnails.
3. **Zoom/pan** — scroll over the canvas (cursor-anchored), drag to pan, press
   `Fit` to restore; resize the window and confirm the canvas re-fits its
   backing store.
4. **Colour** — switch `Colour` through Cluster / Density / Date / Checkpoint;
   points recolour (in this library: 2 cluster colours, a density gradient, a
   date gradient, 6 checkpoint categories).
5. **Thumbnails** — zoom in past ~2.5×; cached thumbnails appear for the
   visible points and grow with zoom.
6. **Hover/click** — hover a point for the tooltip, click it to land on
   `/posts/{uploadDate}`.
7. **Cluster highlight** — click a cluster card; its points stay bright, the
   rest dim; click again to clear.
8. **Search** — `/search`, type `portrait`, submit: ranked grid with cosine
   scores (observed top score 0.660 here), click a result to open its post;
   `Load more` appends the next page.
9. **Similar panel** — open any post: the panel shows 12 neighbours with scores
   and the model selector; changing the model refetches.
10. **Mobile** (390×844) — `/map` stacks the sidebar under a 360 px canvas and
    one-finger pan works; `/search` grid collapses to two columns.

Executed against the live dev stack on 2026-10-17 with headless Chromium:
steps 1–9 verified, incl. navigation, tooltip text
(`hair breasts quality density 0.166 Aug 23, 2026`), 12 similar cards, and the
mobile column layout; **no browser console or page errors**.

## Tests

```bash
cd app
npx vitest run src/lib/__tests__/mapView.test.ts \
  src/lib/server/services/embedding/__tests__/mapPointMeta.test.ts \
  src/lib/server/services/embedding/__tests__/mapRoutes.test.ts \
  src/lib/__tests__/embeddingModelSelect.test.ts \
  src/lib/__tests__/similarImagesPanel.test.ts
npm test          # 21 files, 144 tests
npm run check     # 89 pre-existing errors, 0 in the new files
npx prettier --check <touched files>
```

`mapView` covers bounds/fit/round-trip/zoom-at-cursor/limits/hit-test/visible
subset/thumbnail cap, the density/date scales, date bucketing, checkpoint
categorisation and the radius/distance helpers. `mapRoutes` covers both the
unchanged default `include` shape and the `include=meta` join (including a
missing image row). The two component tests are cheap smoke tests: the selector
(mocked model list + failure fallback) and the similar panel (score rendering +
empty state).
