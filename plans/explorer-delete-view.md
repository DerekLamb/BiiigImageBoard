# Explorer view for `/review` — fast bulk delete

**Status:** design draft, awaiting approval on §9 decisions.
**Owner decisions locked:** grid of whole images (not cropped thumbs); `X`/`P`
mark-then-batch; single-page selection only; instant delete; selection clears
on filter/search change; server `stat()` for size/dimensions.

## 1. Goal

Replace the one-image-at-a-time `/review` page with an explorer-style grid so
40+ images can be deleted quickly, using drag/marquee select, shift-click
ranges, ctrl/cmd-click toggles, and instant delete.

## 2. Reality check on "full size image, smaller"

Measured in this repo (`app/images`, 371 files):

| Metric                            | Value                                             |
| --------------------------------- | ------------------------------------------------- |
| Total size                        | 507 MB                                            |
| Average file                      | 1.4 MB                                            |
| Largest files                     | 4096×4096 16 MB, 4864×3328 16 MB, 6144×6144 10 MB |
| Existing thumbnails (`app/thumb`) | 371 files, 3.6 MB total, **200×150**              |

Two consequences:

1. **200×150 thumbnails are too small** to judge AI artifacts or near-duplicates
   — this is why the owner wants the full image. Agreed.
2. **Rendering the actual files in a 200-cell grid is not viable.** 200 cells ×
   1.4 MB ≈ **280 MB** of transfer, and decoded bitmaps are far worse: a
   4096×4096 PNG is 64 MB decoded, so a page of large images would be multiple
   GB of RAM and would crash the tab. `/images/[slug]` also sets
   `Cache-Control: immutable`, so these are big cold loads.

**Resolution:** a third size tier — a **preview** (long edge 720 px, webp q80,
≈40–80 KB), generated ahead of time with `sharp` (already a dependency). That is
"the full image, just smaller" in the visual sense the owner asked for, at
~7.6 MB for 200 cells instead of ~280 MB. It also keeps the whole frame visible
(no crop), which is what matters for judging.

Measured on 60 real images (10 largest + 50 mixed): 148.9 MB of originals →
2.23 MB of previews, **66.7× smaller**; median 43 ms, p90 173 ms per image;
~25 s to backfill all 371.

### 2.1 Loading strategy — thumbnails first, previews as an upgrade

Cells render the **existing 200 px thumbnail immediately** (≈10 KB, already on
disk for all 371 images), then swap to the 720 px preview when the cell enters
the viewport and the doc has a `previewPath`. The preview is a progressive
enhancement, never a requirement:

- `previewPath` is an **optional** field on the doc, written by the backfill
  script. No `previewPath` → the cell never requests a preview at all.
- `/preview/[imageName]` only **serves** files; it never resizes. A miss is a
  plain `404` with `Cache-Control: no-store`, so the cell keeps its thumbnail and
  a later backfill is picked up without a stale negative cache.
- **Nothing in the app is load-bearing on previews having been generated.** A
  fresh install with only thumbnails renders correctly; previews only improve
  fidelity.

`scripts/backfill-previews.mjs` (`npm run backfill:previews`) generates the
tier and sets `previewPath`; it writes the file _before_ updating the doc so a
doc never points at a missing preview. Eventual goal is to generate previews at
upload time; the script is the stopgap that keeps the grid honest meanwhile.

Fallback chain per cell: `thumbnail` (always) → `preview` (when `previewPath`
exists) → `imagePath` (only if both fail).

## 3. Layout — implemented

```
┌ toolbar: [search] [notag] [size ▾] [Grid|List]        [12 selected] ┐
├───────────────────────────────────────────────────────────────────┤
│  grid of uniform 4:3 cells, whole image contained, name + size on  │
│  hover/focus; selected cells get an accent border + dimmed check    │
│  ...                                                               │
└───────────────────────────────────────────────────────────────────┘
   selection bar (sticky bottom): "12 selected · Delete · Clear"
```

- **Uniform 4:3 cells**, `object-fit: contain`, fixed row height. Uniformity is
  not cosmetic: marquee hit-testing and shift-range ordering both depend on a
  predictable grid. Masonry is explicitly rejected for v1.
- Cells are **not** `image.svelte` — that component navigates on click and owns
  its own anchor. New `reviewCell.svelte` renders the preview + selection/flag
  overlay so the click handler belongs to the grid.
- The single-image viewer (fit/100%, prompt, tags) stays reachable: **click**
  a cell opens it in a **fit** panel using the existing `Image` +
  `imageViewMode` plumbing. Nothing we shipped in the display-modes work is
  thrown away.
  - **Desktop (≥1024px):** a side panel next to the grid — the grid stays
    visible and keeps its scroll position, so reviewing and selecting
    alternate without losing your place.
  - **Mobile/tablet (<1024px):** a floating window overlaying the grid with an
    explicit close button (and `Esc`), since a side-by-side split does not fit.
  - The panel opens in fit; 100% / Open original stay available inside it via
    the existing mode control.
- Toolbar reuses the existing `SearchBar` / size control; the sidebar
  (`SideBar`, `TagSection`) stays as-is.

## 4. Selection model

State in a new `app/src/lib/stores/reviewSelection.svelte.ts`:

```ts
const selected = new SvelteSet<string>(); // reactive Set, no reassignment hack
let anchorId = $state<string | null>(null);
let focusId = $state<string | null>(null);
```

`SvelteSet` is available in the installed Svelte 5 (`svelte/reactivity`), and
avoids the "reassign to trigger reactivity" pattern used in `postsSmart`.

| Input                  | Behaviour                                                     |
| ---------------------- | ------------------------------------------------------------- |
| click                  | select only · sets anchor                                     |
| `Ctrl/Cmd+click`       | toggle · sets anchor                                          |
| `Shift+click`          | range anchor→target, **replaces** selection                   |
| `Ctrl/Cmd+Shift+click` | range anchor→target, **adds**                                 |
| drag on empty space    | marquee replaces; `Ctrl+drag` adds; auto-scroll near edges    |
| `Ctrl/Cmd+A`           | select all **loaded** ids (single page — no cross-page in v1) |
| `Esc`                  | clear selection                                               |
| `Space`                | toggle focused cell                                           |
| `Shift+↑↓←→`           | extend from anchor to new focus                               |
| `X` / `P`              | flag reject / pick on focused cell, then advance focus        |
| `Delete` / `Backspace` | delete selection instantly (§6)                               |

Anchor semantics follow the OS file explorer, including the bug worth avoiding:
**a ctrl-deselect must not move the anchor** (it only moves on plain/ctrl
click). Prior art: [Explorer/Finder shift-click algorithm](https://stackoverflow.com/questions/2959887/algorithm-for-shift-clicking-items-in-a-collection-to-select-them),
[TanStack row selection anchor vs. focus](https://tanstack.com/table/latest/docs/framework/react/guide/row-selection).

Marquee: cache cell rects at pointer-down, hit-test with rAF-throttled
`pointermove`, toggle `aria-selected` only on changed cells. 200 cells is
trivial; no virtualisation needed at `REVIEW_PAGE_SIZE = 200`.

Touch: `touch-action: pan-y` on cells so normal scrolling still works; a
long-press (existing `holdClick` action) enters selection mode, then taps
toggle. The marquee only starts from a pointer-down on empty grid space.

a11y: `role="grid"` + `aria-multiselectable="true"`, `aria-selected` per cell,
roving tabindex (one `tabindex="0"`), polite live region announcing
"12 of 200 selected". Per [APG grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/).

## 5. Triage flags (`X`/`P`) — implemented

`X` flags a reject and advances focus, `P` flags a pick and advances. The
selection bar then offers **`Delete N flagged`**, which deletes only the
`reject` set (`flaggedIds()`), leaving picks and the rest of the selection
alone — so a triage pass can keep going after a delete. Picks are never
deleted by that button; they exist to mark "keep" explicitly.

Mark-then-batch, modeled on Lightroom/Photo Mechanic culling: `X` flags
reject, `P` flags pick, both advance focus to the next cell so a run of 40
rejects is a run of `X` presses. The flagged set is just another selection
source:

- `X` → `flagged.add(id)` and `selected.add(id)` so the batch action is visible
- `P` → `flagged.delete(id)` and `selected.delete(id)`
- selection bar shows "N flagged"; `Delete` deletes the selection as usual

Flags are **client-side only** in v1 (no DB field, no `favorite`/`hidden`
reuse — those already mean something else in `DocTypes.ts`).

## 6. Instant delete — implemented (option C)

**Decision: option C, soft delete to `trash/`.** Implemented server-side; the
UI wiring lands with the grid.

Original problem: `imageController.deleteImage` hard-deleted
(`ImageModel.deleteImage` + `fs.unlink`), with no trash directory and no restore
path anywhere in the repo, so "instant" meant irreversible — unacceptable when
the gesture targets 40+ images at once.

### 6.1 How the delete works now

`trashService.trashImage(doc)`:

1. moves `images/<file>` → `trash/<id>/image.<ext>`, plus `thumb.webp` and
   `preview.webp` when those files exist;
2. writes `trash/<id>/record.json` — the delete timestamp, the original paths,
   and the **full doc snapshot**;
3. then removes the DB doc via `ImageModel.deleteImage`.

If step 3 fails, the files are moved back and the trash folder is removed, so an
image is never left half-deleted. Unsafe ids are rejected rather than sanitised
(no path traversal out of `trash/`).

**The doc is still removed, not flagged.** An earlier sketch used a `deletedAt`
field, but that would require every listing/count query (`findImages`,
`countAllImages`, `countFilteredImages`, `getAdjacents`, …) to learn to exclude
flagged docs — one missed query leaks deleted images into the UI. Removing the
doc keeps all existing query semantics intact, and the snapshot in
`record.json` makes restore exact (same `_id`, tags, prompt, `uploadDate`).

### 6.2 Endpoints

- `POST /api/review/delete { imageIds: string[] }` — one request per gesture,
  not one per image. The old `{ imageId }` shape still works. Response:
  `{ success, message: "Deleted N of M", results: [{id, success, message}], missing: [...] }`.
- `POST /api/review/restore { imageIds: string[] }` — undo. Re-inserts the doc
  snapshot and moves the files back.
- `trashService.purge(maxAgeDays = 7)` — permanent removal, scheduled by
  `trashPurge.ts` (see 6.4).

### 6.3 Trash UI (next)

Bulk delete has no confirmation dialog by design: the row disappears instantly
and the selection bar shows `Deleted 12 · Undo` for ~10 s. Undo calls the
restore endpoint with the same ids; failures keep the selection and surface a
toast. A `trash/` browse view (list + restore + purge) is optional and not in
v1.

### 6.4 Purge scheduling

`trashPurge.ts` runs one sweep 60 s after startup and then every 24 h, wired from
`hooks.server.ts` next to the embedding/map bootstraps. HMR-safe via a
globalThis flag, non-blocking, `unref()`'d so it never holds the process open,
and a failed sweep is logged rather than thrown. Retention is 7 days, overridable
with `TRASH_RETENTION_DAYS` / `TRASH_PURGE_INTERVAL_HOURS`.

It lives beside `trashService` rather than inside `cleanupService.ts`: that module
orchestrates ComfyUI image operations and has no scheduling of its own, so a timer
there would make every caller of a cleanup job pay for it.

## 6.5 What shipped (grid UI)

Built and verified against the running dev server:

| Piece                                                          | File                                           |
| -------------------------------------------------------------- | ---------------------------------------------- |
| Selection + triage flags (runes store, `SvelteSet`)            | `src/lib/stores/reviewSelection.svelte.ts`     |
| Cell: thumbnail first, preview upgrade, flag badge             | `src/lib/svelteComponents/reviewCell.svelte`   |
| Grid: marquee, roving focus, click/shift/ctrl, `X`/`P`, delete | `src/lib/svelteComponents/reviewGrid.svelte`   |
| Sticky selection bar with Undo                                 | `src/lib/svelteComponents/selectionBar.svelte` |
| Fit panel: desktop side panel, mobile floating window          | `src/lib/svelteComponents/reviewPanel.svelte`  |
| Page wiring: instant delete, undo, infinite scroll, panel      | `src/routes/review/+page.svelte`               |
| File sizes for the cells                                       | `src/lib/server/reviewListing.ts`              |

Behaviour confirmed end-to-end with Playwright against the dev server:

- marquee drag selected 9 cells from a 58-image page; shift-click selected a
  contiguous range; ctrl-click toggled one;
- "Select all" selected all 58; Delete removed 3, the grid dropped to 55 and the
  bar offered "Deleted 3 · Undo"; Undo restored the count to 58;
- the grid requested 58 thumbnails and 58 previews (both tiers load), no console
  errors;
- Escape closed the desktop panel; the mobile panel renders as a fixed overlay
  (12 px inset, 40×40 close button) above the sticky nav.

Two things found and fixed while testing: the mobile panel's close button was
buried under the sticky nav (`z-index` 60 vs the nav's 1000 — now 1100), and the
sticky selection bar covered the last grid row (the scroll container now has
64 px bottom padding).

## 7. Server `stat()` for size/dimensions

- **File size**: `stat()` the 200 paths during page load / page API. 200
  syscalls is ~1 ms; no schema change. Shown in the cell tooltip and in a
  Details/list view.
- **Pixel dimensions**: `sharp().metadata()` per image is ~5 ms → ~1 s for 200,
  too slow per request. Backfill once and store `width`/`height` on the image
  doc (schema addition + one-off script over the 371 files), then it is free.
- A `GET /api/review/ids` endpoint (ids only, same filter) is **out of scope**
  for v1 per the single-page decision, but the shape is left open.

## 8. Files — implemented

| Action   | Path                                                                                        |
| -------- | ------------------------------------------------------------------------------------------- |
| new      | `app/src/lib/stores/reviewSelection.svelte.ts`                                              |
| new      | `app/src/lib/svelteComponents/reviewCell.svelte`                                            |
| new      | `app/src/lib/svelteComponents/reviewGrid.svelte` (marquee + roving tabindex)                |
| new      | `app/src/lib/svelteComponents/selectionBar.svelte`                                          |
| new      | `app/src/routes/api/preview/[id]/+server.ts` (sharp resize + disk cache)                    |
| changed  | `app/src/routes/review/+page.svelte` (grid + retained viewer panel)                         |
| changed  | `app/src/routes/api/review/delete/+server.ts` (accept `imageIds[]`)                         |
| changed  | `app/src/lib/server/controllers/imageController.ts` (soft delete to `trash/`)               |
| changed  | `app/src/lib/server/services/cleanupService.ts` (schedule the purge)                        |
| changed  | `app/src/lib/server/models/imageModel.ts` (`width`/`height` fields only)                    |
| **done** | `app/src/lib/server/services/imagePaths.ts` — layout + path helpers                         |
| **done** | `app/src/lib/server/services/trashService.ts` — trash/restore/purge                         |
| **done** | `app/src/lib/server/services/__tests__/trashService.test.ts` — 6 cases                      |
| **done** | `app/src/routes/api/review/delete/+server.ts` — accepts `imageIds[]`                        |
| **done** | `app/src/routes/api/review/restore/+server.ts`                                              |
| **done** | `app/src/lib/server/controllers/imageController.ts` — `deleteImage` → trash, `restoreImage` |
| **done** | `app/src/lib/server/controllers/fileController.ts` — allow-list gains `preview/`, `trash/`  |

No new dependencies. License check done: DragSelect 3.x is **GPL-3.0** (this repo
is Apache-2.0 — rejected); Selecto is MIT but pulls 10 deps; the marquee is
~120 lines of pointer events, so it is written in-house.

## 9. Decisions

Resolved:

1. **Delete safety → option C**, soft delete to `trash/` with a doc snapshot and
   a restore endpoint. Implemented (§6).
2. **Viewer access → fit panel**: side panel on desktop, closable floating
   window on mobile (§3).
3. **Preview tier → 720 px webp, generated ahead of time**, loaded lazily on top
   of the existing thumbnail. Implemented as plumbing only: `/preview/[imageName]`
   serves files, `scripts/backfill-previews.mjs` generates them, and the doc's
   optional `previewPath` decides whether a cell asks for one (§2.1).
4. **Grid cell fit → `contain`** (uniform 4:3 cells, whole frame, letterboxed).
5. **Trash retention → 7 days**, purged on a timer: one sweep 60 s after startup,
   then every 24 h (`trashPurge.ts`, wired from `hooks.server.ts`, §6.4).

Still open:

1. **Preview generation at upload time:** the eventual goal; the backfill script
   is the stopgap. Confirm it should move into the upload path next.
