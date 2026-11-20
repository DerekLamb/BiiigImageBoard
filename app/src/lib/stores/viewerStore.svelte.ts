import { browser } from '$app/environment';

/**
 * Image viewer display mode: "fit" (whole image visible in a bounded stage)
 * or "actual" (1:1 pixels, scrolled inside the stage).
 *
 * State is module-level `$state` (Svelte 5 runes), so any component can read
 * `imageViewMode.mode` reactively. The choice is persisted per tab in
 * `sessionStorage`: a browser session is the tab lifetime, so a fresh tab
 * starts in Fit while the choice survives navigation and reloads.
 *
 * The mode is mirrored onto `<html data-image-view-mode>`. `app.html` sets that
 * attribute from `sessionStorage` before the first paint and the viewer styles
 * answer to it, so a reload never flashes a fit-sized image before switching
 * to 100% (the server cannot know a per-tab choice).
 */
export type ImageViewMode = 'fit' | 'actual';

const STORAGE_KEY = 'imageViewMode';
const HTML_ATTR = 'data-image-view-mode';

function isImageViewMode(value: unknown): value is ImageViewMode {
	return value === 'fit' || value === 'actual';
}

function storedMode(): ImageViewMode {
	if (!browser) return 'fit';
	const stored = sessionStorage.getItem(STORAGE_KEY);
	return isImageViewMode(stored) ? stored : 'fit';
}

function reflect(mode: ImageViewMode): void {
	if (browser) document.documentElement.setAttribute(HTML_ATTR, mode);
}

const state = $state<{ mode: ImageViewMode }>({ mode: storedMode() });

// app.html normally does this before first paint; re-asserting here keeps
// contexts without that script (tests, client error pages) consistent.
reflect(state.mode);

export const imageViewMode = {
	/** Current mode — read it in templates or `$derived` to stay reactive. */
	get mode(): ImageViewMode {
		return state.mode;
	},
	set(mode: ImageViewMode): void {
		if (!isImageViewMode(mode)) return;
		state.mode = mode;
		if (browser) sessionStorage.setItem(STORAGE_KEY, mode);
		reflect(mode);
	}
};
