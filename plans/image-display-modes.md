# Image display modes — fit-to-screen + actual size

**Status:** implemented 2026-11-02 (see §11).
**Owner decisions:** Fit + 100% + Open original; no fullscreen/lightbox. Fit resets on a new browser session. The old full-width rendering was a mistake and is removed. `/review` is included in this change.

## 1. Problem

On `/posts/[slug]`, the original image is always rendered at 100% of the
content column:

- `app/src/lib/image.svelte:132` — `.container img { width: 100%; height: auto; }`
- `app/src/routes/posts/[slug]/+page.svelte:477` — `.imageWindow` has no
  height/max-height and lets the image drive its own height.

A 1024×1536 portrait in a ~1400 px-wide desktop column renders ~1400×2100;
a square 1024 image renders at roughly viewport width and can still push the
page chrome below the fold. The user must scroll the page just to see the
bottom of the image. The same pattern exists on `/review`
(`app/src/routes/review/+page.svelte:333` `.imageArea` is not height-bounded,
so `.reviewMedia { max-height: 100% }` has nothing reliable to measure
against).

The readme already lists this as a TODO:

> Add image display options (full size, fill screen size, etc…)

## 2. Goal

1. **Default:** the whole image is visible without page scrolling on ordinary
   screens (desktop, tablet, phone), with the image centered in a bounded
   stage.
2. **Keep full-size access:** one click switches to 1:1 pixels, with scrolling
   contained inside the image stage rather than moving the whole page.
3. **Escape hatch:** an "Open original" link opens the raw image in a new tab
   (browser provides its own fit/zoom controls).
4. **No regressions:** thumbnail grids, search results, and the
   similar-images strip keep their current layout.
5. **`/review` gets the same bounded stage and Fit / 100% controls.**
6. **No server/DB/API changes and no new dependencies.**

Non-goals for v1:

- lightbox/fullscreen overlay with zoom/pan gestures;
- changing the listing grids' thumbnail sizing;
- adding a third "fill width" or "cover" mode (the current painful behavior);
- image editing, crop, or upload-time resizing.

## 3. UX specification

### 3.1 Detail page layout

```
[← Posts]  filename.png                    [ Fit | 100% ] [ Open original ]
+-----------------------------------------------------------------------+
|                                                                       |
|                    image, contained in stage                          |
|                                                                       |
+-----------------------------------------------------------------------+
<<<                 filename.png                    >>>
```

- The stage is bounded by `calc(100dvh - <chrome>)`; the image never makes the
  page taller than the stage on first paint.
- **Fit** (default): `object-fit: contain` semantics; the entire image is
  visible, centered, with no crop. Letterboxing uses the existing stage
  background (`--bg-secondary`).
- **100%**: natural CSS-pixel dimensions (`width: auto; height: auto;
max-width: none; max-height: none`). If it is bigger than the stage, the
  stage scrolls (both axes); the page itself does not move to reveal the
  image.
- The toggle is persisted in `sessionStorage` under `imageViewMode`
  (`'fit' | 'actual'`). It survives navigation/reloads within the tab, and
  resets to Fit when a new browser session starts. No per-image state.
- **Videos**: always use the bounded stage; hide Fit/100% for video, keep
  "Open original". Video controls remain native.
- **Prev/next**: in Fit mode, the left/right click zones span the full image
  stage, not just the rendered image width. This keeps thin/portrait images
  easy to navigate. In 100% mode, disable click-navigation so clicking/dragging
  inside the scroll area does not navigate; `ContentNav` remains the explicit
  prev/next control. Esc/arrow-key navigation is not added in v1.

### 3.2 Control placement and accessibility

- On desktop, controls sit as a compact overlay row in the top-right of the
  image stage so they remain reachable if fullscreen is added later.
- On mobile (≤768 px) the overlay is replaced by a thin, full-width
  status-light bar inside the stage, directly below the image: three slots for
  **Fit**, **100 %**, and **Open original**. The active mode lights its status
  LED and tints its slot; the third slot opens the raw image. Keeping the bar
  out of the picture means the image is never obscured and the controls stay
  reachable while the 100 % canvas scrolls.
- Use real buttons with `aria-pressed`, wrapped in
  `<div role="group" aria-label="Image display">`.
- Visible focus states; minimum 36×36 px hit area on desktop and 44×44 px on
  coarse pointers.
- Use theme tokens (`--bg-secondary`, `--border-color`, `--text-primary`)
  rather than hardcoded colors.
- "Open original" is a normal `<a target="_blank" rel="noopener noreferrer">`
  to `/{image.imagePath}`; the existing image route already requires the
  session cookie, so same-origin new-tab loading works.

### 3.3 Bounded-stage math

Use a CSS variable so the `Image` component does not need to know page chrome:

```css
.imageWindow {
  --viewer-max-h: calc(100vh - 12rem);
  --viewer-max-h: calc(100dvh - 12rem);
  max-height: var(--viewer-max-h);
}
@media (max-width: 768px) {
  .imageWindow {
    --viewer-max-h: calc(100vh - 9rem);
    --viewer-max-h: calc(100dvh - 9rem);
  }
}
```

- Desktop: 12 rem (192 px) covers logo + navbar + post header + gaps.
  At 1440×900 the stage is 708 px; at 1366×768 it is 576 px.
- Mobile: 9 rem (144 px) covers the 48 px sticky top bar, back-link row, and
  gaps. At 390×844 the stage is 700 px.
- The value must be verified with the dev harness at 1440×900, 1366×768,
  768×1024, and 390×844; tune the rem values in the implementation if the
  measured header is taller. `dvh` handles mobile browser chrome; the `vh`
  line is the fallback.
- `scrollbar-gutter: stable` on the stage in 100% mode avoids a layout jump
  when scrollbars appear.
- No fixed pixel height for the stage; `max-height` keeps small images from
  getting a large empty box.

## 4. Technical design

### 4.1 Extend `Image`, do not change its default

`app/src/lib/image.svelte` is shared by grids, search, similar images, and the
detail page. Add an opt-in prop; leave the default behavior byte-identical.

```svelte
export let displayMode: 'grid' | 'fit' | 'actual' = 'grid';
export let clickNavigation = true;
```

- `grid` (default): current `.container img { width: 100%; height: auto;
object-fit: cover }`; all existing call sites unchanged.
- `fit`:
  - container stays 100% wide and centers its content; drop its 4 px padding
    so the image can use the full stage height;
  - anchor is a flex/centering wrapper;
  - image uses `width: auto; height: auto; max-width: 100%;
max-height: var(--viewer-max-h, 100%); object-fit: contain;`.
- `actual`:
  - container width 100%;
  - anchor `display: block; width: max-content; margin-inline: auto;`;
  - image uses natural size (`max-width: none; max-height: none`);
  - scrolling is handled by the stage, not by the shared component.
- `clickNavigation=false` makes `handleClick` a no-op for the image area, so
  the 100% scroll surface cannot accidentally trigger prev/next.

This avoids `:global()` selectors reaching into the component and keeps all
future consumers (review, lightbox) able to opt in.

### 4.2 New persistent viewer store

Add `app/src/lib/stores/viewerStore.svelte.ts` (Svelte 5 runes, matching
`src/lib/returnTo.svelte.ts` — see the revision notes in §11 for why the
legacy `writable` store was dropped):

```ts
import { browser } from "$app/environment";

export type ImageViewMode = "fit" | "actual";

const STORAGE_KEY = "imageViewMode";
const HTML_ATTR = "data-image-view-mode";

function isImageViewMode(value: unknown): value is ImageViewMode {
  return value === "fit" || value === "actual";
}

function storedMode(): ImageViewMode {
  if (!browser) return "fit";
  const stored = sessionStorage.getItem(STORAGE_KEY);
  return isImageViewMode(stored) ? stored : "fit";
}

function reflect(mode: ImageViewMode): void {
  if (browser) document.documentElement.setAttribute(HTML_ATTR, mode);
}

const state = $state<{ mode: ImageViewMode }>({ mode: storedMode() });

reflect(state.mode);

export const imageViewMode = {
  get mode(): ImageViewMode {
    return state.mode;
  },
  set(mode: ImageViewMode): void {
    if (!isImageViewMode(mode)) return;
    state.mode = mode;
    if (browser) sessionStorage.setItem(STORAGE_KEY, mode);
    reflect(mode);
  },
};
```

The store is **not** the source of truth for styling: it mirrors the mode onto
`<html data-image-view-mode>`, which `app.html` also sets from `sessionStorage`
before the first paint. CSS answers to that attribute, so a reload in 100 %
never flashes a fit-sized image while hydration catches up (the server cannot
know a per-tab choice without a cookie).

A browser session is the tab lifetime: Fit is the default on a fresh session,
while the chosen mode survives navigation and reloads within the tab. Validate
the stored value so a stale/corrupt value cannot break the page. `viewerStore`
is deliberately separate from `searchStore`; grid size and image display mode
are different concerns.

### 4.3 `posts/[slug]/+page.svelte`

Markup:

```svelte
<div class="postHeader">
	<BackToPrevious ... />
	<span class="postName">{data.image.originalName}</span>
</div>

<div class="imageWindow">
	{#if data.image.type === 'image'}
		<div class="viewerControls" role="group" aria-label="Media display">
			<button
				aria-pressed={imageViewMode.mode === 'fit'}
				onclick={() => imageViewMode.set('fit')}
			>Fit</button>
			<button
				aria-pressed={imageViewMode.mode === 'actual'}
				onclick={() => imageViewMode.set('actual')}
			>100%</button>
			<a href={'/' + data.image.imagePath} target="_blank" rel="noopener noreferrer">
				Open original
			</a>
		</div>
	{/if}

	<!-- `.imageStage` marks "still image" (SSR-known) so videos never become a
	     scroll surface in 100% mode. Mode styling is CSS-driven, see below. -->
	<div class="viewerCanvas imageStage">
		{#if data.image.type === 'video'}
			<Video src={'/' + data.image.imagePath} />
		{:else}
			<Image
				src={'/' + data.image.imagePath}
				displayMode={imageViewMode.mode}
				clickNavigation={imageViewMode.mode === 'fit'}
				leftLink={data.adjacents?.prev?.uploadDate}
				rightLink={data.adjacents?.next?.uploadDate}
			/>
		{/if}
	</div>
</div>
```

Page CSS direction:

```css
.imageWindow {
  position: relative;
  --viewer-max-h: calc(100vh - var(--app-chrome));
  --viewer-max-h: calc(100dvh - var(--app-chrome));
  max-height: var(--viewer-max-h);
  display: flex;
  flex-direction: column;
  background-color: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 8px;
  box-shadow: 0 0 20px rgba(0, 0, 0, 0.205);
}
.viewerCanvas {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
/* 100% mode, keyed on the pre-paint <html> attribute rather than a class the
   server cannot know. `.imageStage` keeps video contained. */
:global(html[data-image-view-mode='actual']) .viewerCanvas.imageStage {
  display: block;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
}
.viewerControls {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  gap: 4px;
  padding: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bg-secondary) 88%, transparent);
  border: 1px solid var(--border-color);
}
```

- `.postHeader` should use `align-items: center`; keep `.postName`
  `min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space:
nowrap;` so the header does not add a second row.
- The existing left/right click behavior and `ContentNav` remain unchanged in
  Fit mode.
- The stage keeps the existing border/shadow, so the page still looks like the
  current post detail.

### 4.4 `video.svelte`

`app/src/lib/video.svelte` is only used on the detail page. Change its media
rule to respect the stage:

```css
.container video {
  max-width: 100%;
  max-height: var(--viewer-max-h, 80vh);
  width: auto;
  height: auto;
  display: block;
  margin: 0 auto;
}
```

No new video-specific toggle. The native control bar remains.

### 4.5 `/review` (included)

`/review` had the same class of bug: `.reviewContainer` used `min-height`, so
`.imageArea` was not reliably bounded and `.reviewMedia { max-height: 100% }`
did not prevent the page from growing. The implementation gives
`.reviewContainer` a viewport-based height, wraps the media in a `.mediaScroll`
stage, and reuses the same `imageViewMode` store and Fit / 100% / Open original
controls. Video stays in Fit mode and has no size toggle.

## 5. Explicitly out of scope (v1)

- Fullscreen/lightbox overlay (`requestFullscreen`, custom dialog, focus trap,
  swipe/zoom/pan gestures) — explicitly excluded by the owner.
- Changes to `image.svelte`'s default sizing for grids, `contentGrid`,
  `ImageCard`, `search`, `similarImagesPanel`, and the map.
- Changing image storage, thumbnail generation, or the `/images/[slug]` route.
- Per-image or per-user (server-side) display preferences.

## 6. Implementation order

1. Add `viewerStore.ts` and unit-test its default + persisted `'actual'` value.
2. Add `displayMode`/`clickNavigation` props and scoped CSS to
   `app/src/lib/image.svelte`; verify the default `grid` path is unchanged.
3. Add the bounded stage, overlay controls, and mode plumbing to
   `app/src/routes/posts/[slug]/+page.svelte`.
4. Update `app/src/lib/video.svelte` to respect `--viewer-max-h`.
5. Run `npm run format` on touched files, then `npm run check`, `npm run lint`,
   and `npm test` from `app/`.
6. Add and run dev-harness scenarios for desktop + mobile (below).
7. Manually verify: small square image, 1024×1536 portrait, wide panorama,
   very tall image, and a video if present in the dev data.

## 7. Test plan

### Unit

- `viewerStore` defaults to `'fit'` when `localStorage` is empty or invalid.
- `viewerStore` reads `'actual'` from `localStorage` and persists changes.
- `Image` with default props still renders the grid class/sizing; with
  `displayMode="fit"` / `"actual"` it applies the expected class/attributes
  (a light DOM assertion is enough; do not assert computed pixel geometry in
  jsdom).

### Dev harness

Add `dev/harness/scenarios/image-viewer-desktop.json` (1440×900) and
`image-viewer-mobile.json` (390×844):

1. Navigate to `/posts`, click a post link, wait for `.imageWindow img`.
2. Assert `imageWindow.getBoundingClientRect().bottom <= window.innerHeight`
   at scroll 0 (Fit is the default).
3. Assert the image rect is fully inside the stage.
4. Screenshot `viewer-fit-<viewport>` (viewport screenshot, not fullPage).
5. Click the `100%` button; assert the stage is a scroll container
   (`scrollHeight > clientHeight` or `scrollWidth > clientWidth` for a large
   test image) and that the page's `scrollY` did not jump.
6. Screenshot `viewer-actual-<viewport>`.
7. Reload; assert `100%` remains `aria-pressed="true"` (persistence).
8. Click `Fit`; assert the full image is again inside the stage.

If a video exists in the fixture data, add a video step to confirm its bottom
stays inside the viewport.

### Manual / regression

- `/posts`, `/postsByDate`, `/postsDynamic`, `/postsSmart`, `/postGroups`,
  `/search`, and the similar-images strip look unchanged at 1440 and 390.
- Prev/next still works by clicking sides in Fit mode; the clickable halves
  span the whole stage (verified with a 1536×2048 portrait: image 531 px,
  click surface 1294 px at 1440×900).
- In 100% mode, clicking inside the image does not navigate; `ContentNav`
  prev/next still works.
- Keyboard: Tab reaches Fit, 100%, and Open original; `aria-pressed` is
  announced correctly.
- Theme: light and dark both keep readable controls and correct letterboxing.
- Mobile: URL-bar show/hide does not leave the stage taller than the viewport
  (`dvh`), and the sticky nav does not overlap the controls.

## 8. Risks and mitigations

| Risk                                                           | Mitigation                                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Changing shared `Image` breaks grids                           | New prop defaults to `'grid'`; all existing call sites untouched; harness regression screenshots for listing pages                 |
| Hardcoded `12rem`/`9rem` chrome budget is wrong on some layout | Verify at four target viewports; tune values; `dvh` fallback; keep stage `max-height` not fixed `height` in Fit mode               |
| 100% mode traps page scrolling on mobile                       | Stage is the only scroll container with `overscroll-behavior: contain`; keep `ContentNav` outside the stage; test touch scrolling  |
| Clicking a scrolled image accidentally navigates               | `clickNavigation={false}` in actual mode                                                                                           |
| Scrollbar appearance shifts layout                             | `scrollbar-gutter: stable` on the actual-size canvas                                                                               |
| Auth-protected original in a new tab fails                     | Same-origin request sends the session cookie; verify logged-in and logged-out behavior; logged-out currently redirects to `/login` |
| Fullsize inspection still feels limited on phones              | "Open original" is the v1 escape hatch; evaluate a v2 lightbox with pinch/zoom after owner feedback                                |

## 9. Acceptance criteria

- [x] On a fresh visit to a post detail page, the entire image fits inside the
      initial viewport at 1440×900, 1366×768, 768×1024, and 390×844 without
      page scrolling.
- [x] A visible **Fit / 100%** control switches modes; the choice survives a
      reload in the same session and resets on a new session.
- [x] In 100% mode the image renders at natural CSS-pixel size and the stage
      scrolls internally; the page does not grow to fit the image.
- [x] In Fit mode, the full stage's left/right halves navigate to adjacent
      posts, including thin images that do not fill the stage width.
- [x] In 100% mode, dragging/clicking inside the image does not navigate.
- [x] Videos are bounded by the same stage and remain playable/controllable.
- [x] "Open original" opens the raw image in a new tab.
- [x] `/review` uses the same bounded stage and controls; existing
      grids/search/similar layouts are unchanged.
- [x] `npm test` (181 tests) and `npm run check` show no new failures versus
      the recorded baseline; changed files are Prettier-clean.
- [x] Desktop, mobile, and tablet harness scenarios pass.

## 10. Resolved decisions

1. **Default:** Fit; reset on a new browser session (sessionStorage, no
   long-term preference).
2. **Full size:** Fit + 100% + Open original is enough; no fullscreen/lightbox.
3. **Review page:** include `/review` in the same change.
4. **Third mode:** no "fill width" mode; the old full-width rendering is
   removed from the full-size viewers.
5. **Actual-size gesture:** native scrollbars/touch only; no drag-to-pan.

## 11. Implementation notes

- `app/src/lib/stores/viewerStore.ts` — session-scoped mode store.
- `app/src/lib/image.svelte` — opt-in `displayMode` / `clickNavigation` props;
  the default `grid` path is unchanged. The non-select click handler lives on
  the wrapping `<a>`, and Fit mode makes that anchor full-width, so side-click
  zones span the containing stage rather than the image.
- `app/src/lib/video.svelte` — respects `--viewer-max-h`.
- `app/src/routes/posts/[slug]/+page.svelte` — bounded image stage, desktop
  overlay controls, mobile status-light mode bar, video handling, detail-mode
  persistence. The bar is a `role="group"` with `aria-pressed` Fit/100 %
  buttons and an Original link slot; `--mode-bar-h` is subtracted from the
  canvas max height on mobile so tall images are not clipped.
- `app/src/routes/posts/[slug]/+page.svelte` — the post header gets 12 px of
  top breathing room (desktop and mobile). Desktop keeps the previous
  standalone `← Posts` link with the filename as plain text. At ≤768 px the
  standalone link is hidden and the whole title becomes a breadcrumb button —
  `← Posts / filename.jpg` — linking to the calculated
  `/posts?imageId=…` return page. The chevron and `Posts` label make the
  destination explicit; the filename ellipsizes inside the 36 px chip.
- `app/src/routes/review/+page.svelte` — bounded review stage, controls, and
  internal scrolling in 100% mode.
- `app/src/lib/__tests__/viewerStore.test.ts` — default, restore, invalid value,
  invalid `set()`, `sessionStorage` persistence, and the `<html>` mirror
  (6 cases; see the revision notes below).
- `dev/harness/scenarios/image-viewer-{desktop,mobile}.json` — geometry,
  scroll-container, and control-state checks plus screenshots.

Measured harness results:

- 1440×900 detail: stage `162→872` (viewport 900), image 708×708.
- 1440×900 100%: image 4096×4096, canvas scroll `4096×708`, page width 1440.
- 390×844 detail: stage `82→670`, image 388×549, mode bar `632→669` (three
  129/130/130 px slots), overlay controls hidden, stage fully in viewport.
- 390×844 100%: canvas scroll `4096×663`, page width 390; the earlier 13 px
  page overflow (similar-panel selector row) is fixed (see below).
- 390×844 review: area `137→740`, Fit image 358×358 inside; 100% scroll
  `4096×603`, page width 390.
- 1366×768 and 768×1024 also keep the stage inside the viewport.

### Mobile overflow follow-up (2026-11-20)

The post detail page still scrolled horizontally on phones at this point. The
causes were outside the viewer stage:

- `contentNav.svelte`: the filename had `width: 100%` and no `min-width: 0`, so
  its min-content width pushed the next arrow past the viewport
  (390 → `scrollWidth` 528; 320 → 467).
- `embeddingModelSelect.svelte`: the long model key set the `<select>`'s
  intrinsic min-content width, overflowing the similar-images card by 13 px
  (and the same row on `/search` and `/map`).
- `ContentNav` arrows were 54 px wide each and the 390 px filename line added
  another 1 px of overflow at narrow widths.

Fixes: shrinkable, ellipsized filename in `ContentNav` (fixed-width arrows,
44 px + smaller glyphs at ≤768 px); `min-width: 0` + `flex: 1 1 auto` on the
embedding model row and select; and a 12 px mobile gutter on `.postPage` with
`margin-inline: -12px` on `.imageWindow` so text rows align with the app bar
while the viewer stays full-bleed. Harness re-measure: `documentElement`
`scrollWidth === clientWidth` at 320, 360, 390 and 768; 1440 px desktop
unchanged (filename now centers between the edge arrows instead of using
`width: 100%` thirds). Regression scenario:
`dev/harness/scenarios/posts-mobile-audit.json`.

### Revision — runes store, flash-free reload, keyboard parity

Applied after the implementation above; supersedes the corresponding details in
§3–§4, which are kept as the v1 spec.

- **Store is runes-based.** `app/src/lib/stores/viewerStore.ts` was replaced by
  `viewerStore.svelte.ts` (module-level `$state`, `get mode()` + `set()`),
  matching `src/lib/returnTo.svelte.ts`. Consumers read `imageViewMode.mode`
  instead of `$imageViewMode`; `set()` keeps its signature.
- **Zero-flash reload.** `app.html` renders `data-image-view-mode="fit"` on
  `<html>` and its pre-paint script promotes it to `actual` from
  `sessionStorage` (the same pattern already used for `data-theme`); the store
  mirrors the attribute on `set()`. Viewer sizing CSS answers to that attribute
  instead of an SSR-rendered class: `Image`'s `mode-fit`/`mode-actual` classes
  collapsed into one mode-independent `viewer` marker, `.viewerCanvas.actual`
  and `.mediaScroll.actual` became
  `html[data-image-view-mode='actual'] .…imageStage`, and the unused
  `data-mode` attribute was dropped. `.imageStage` marks a still image, so a
  video opened in 100% mode is no longer treated as a scroll surface.
- **Strict keyboard parity in 100% mode.** `Image` renders
  `href={clickNavigation ? mainLink || '#' : undefined}`, so a 100% image is
  not focusable and cannot be Enter-activated — matching the disabled click.
- **Arrow keys follow the scroll surface.** `/review`'s window keydown no
  longer `preventDefault`s ←/→ while a still image is shown in 100% mode, so
  the arrows pan the image instead of flipping to the next one.
- **Chrome height is one token.** `--app-chrome` (12 rem, 9 rem at ≤768 px) in
  `theme.css` replaces the per-page `--viewer-chrome`, the `/review` container
  heights and `/login`'s `min-height`.
- **`/login`** — themed card with `role="alert"` errors and autocomplete hints,
  plus `try`/`catch`/`finally` around `signIn.email` so a rejected promise
  cannot leave the button stuck on "Logging in…".
