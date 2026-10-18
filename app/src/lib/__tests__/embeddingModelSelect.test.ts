import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node exposes a `localStorage` global without storage unless started with
// `--localstorage-file`; jsdom's window does not replace it. Provide a real one
// before the store module reads it at import time.
vi.hoisted(() => {
	const entries = new Map<string, string>();
	Object.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: {
			getItem: (key: string) => entries.get(key) ?? null,
			setItem: (key: string, value: string) => void entries.set(key, String(value)),
			removeItem: (key: string) => void entries.delete(key),
			clear: () => entries.clear()
		}
	});
});

import { cleanup, render } from '@testing-library/svelte';
import { get } from 'svelte/store';
import EmbeddingModelSelect from '$lib/svelteComponents/embeddingModelSelect.svelte';
import { embeddingModelKey, embeddingQuery, FALLBACK_MODEL_KEY } from '$lib/stores/embeddingStore';

const models = [
	{ modelKey: 'embeddinggemma-2_vis280_d768', dim: 768 },
	{ modelKey: 'siglip2_vis64_d1152', dim: 1152 }
];

beforeEach(() => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => ({ ok: true, json: async () => ({ models }) }))
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('EmbeddingModelSelect', () => {
	it('lists the registered models and selects the first one', async () => {
		const { getByRole } = render(EmbeddingModelSelect);

		await vi.waitFor(() => {
			expect(getByRole('combobox').querySelectorAll('option')).toHaveLength(2);
		});
		expect(get(embeddingModelKey)).toBe(models[0].modelKey);
	});

	it('falls back to the default model when the model list fails', async () => {
		(fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('service down'));
		render(EmbeddingModelSelect);

		await vi.waitFor(() => expect(get(embeddingModelKey)).toBe(FALLBACK_MODEL_KEY));
	});
});

describe('embeddingQuery', () => {
	it('omits modelKey until one is resolved', () => {
		expect(embeddingQuery(null, { q: 'cat' })).toBe('q=cat');
	});

	it('adds modelKey alongside the other parameters', () => {
		expect(embeddingQuery('m', { include: 'meta' })).toBe('include=meta&modelKey=m');
	});
});
