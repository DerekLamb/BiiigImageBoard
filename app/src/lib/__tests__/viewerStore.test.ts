import { beforeEach, describe, expect, it, vi } from 'vitest';

// The store imports `browser` from $app/environment, which re-exports esm-env.
vi.mock('esm-env', () => ({
	BROWSER: true,
	BROWSER_OR_WORKER: true,
	WORKER: false,
	DEV: false
}));

const STORAGE_KEY = 'imageViewMode';
const HTML_ATTR = 'data-image-view-mode';

async function loadStore() {
	return import('$lib/stores/viewerStore.svelte.ts');
}

function htmlMode() {
	return document.documentElement.getAttribute(HTML_ATTR);
}

beforeEach(() => {
	sessionStorage.clear();
	document.documentElement.removeAttribute(HTML_ATTR);
	vi.resetModules();
});

describe('imageViewMode state', () => {
	it('defaults to Fit on a fresh browser session', async () => {
		const { imageViewMode } = await loadStore();
		expect(imageViewMode.mode).toBe('fit');
	});

	it('restores an Actual size choice made earlier in the same session', async () => {
		sessionStorage.setItem(STORAGE_KEY, 'actual');
		const { imageViewMode } = await loadStore();
		expect(imageViewMode.mode).toBe('actual');
	});

	it('ignores an invalid stored value', async () => {
		sessionStorage.setItem(STORAGE_KEY, 'fill-width');
		const { imageViewMode } = await loadStore();
		expect(imageViewMode.mode).toBe('fit');
	});

	it('persists mode changes to sessionStorage', async () => {
		const { imageViewMode } = await loadStore();

		imageViewMode.set('actual');
		expect(sessionStorage.getItem(STORAGE_KEY)).toBe('actual');
		expect(imageViewMode.mode).toBe('actual');

		imageViewMode.set('fit');
		expect(sessionStorage.getItem(STORAGE_KEY)).toBe('fit');
		expect(imageViewMode.mode).toBe('fit');
	});

	// app.html sets this before first paint; the viewer CSS depends on it, so
	// the store must keep the DOM in sync after hydration too.
	it('mirrors the mode onto <html data-image-view-mode>', async () => {
		// The pre-paint script wins the race: sessionStorage already says actual.
		sessionStorage.setItem(STORAGE_KEY, 'actual');
		document.documentElement.setAttribute(HTML_ATTR, 'actual');

		const { imageViewMode } = await loadStore();
		expect(htmlMode()).toBe('actual');

		imageViewMode.set('fit');
		expect(htmlMode()).toBe('fit');

		imageViewMode.set('actual');
		expect(htmlMode()).toBe('actual');
	});

	it('ignores invalid set() calls', async () => {
		const { imageViewMode } = await loadStore();
		imageViewMode.set('fit');

		// @ts-expect-error -- guarding against runtime garbage from storage
		imageViewMode.set('cover');
		expect(imageViewMode.mode).toBe('fit');
		expect(sessionStorage.getItem(STORAGE_KEY)).toBe('fit');
		expect(htmlMode()).toBe('fit');
	});
});
