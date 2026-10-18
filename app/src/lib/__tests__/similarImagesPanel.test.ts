import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node exposes a `localStorage` global without storage unless started with
// `--localstorage-file`; provide a real one before the store module imports.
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
import SimilarImagesPanel from '$lib/svelteComponents/similarImagesPanel.svelte';
import { embeddingModelKey } from '$lib/stores/embeddingStore';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';
const neighbour = {
	imageId: 'img-2',
	score: 0.812,
	image: {
		_id: 'img-2',
		uploadDate: '1700000000000',
		originalName: 'light.png',
		imagePath: 'images/light.png',
		thumbnailPath: 'thumb/light.png'
	}
};

let similarResults: unknown[] = [neighbour];

beforeEach(() => {
	similarResults = [neighbour];
	embeddingModelKey.set(MODEL_KEY);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: string | URL) => {
			const url = String(input);
			if (url.startsWith('/api/embedding/models')) {
				return { ok: true, json: async () => ({ models: [{ modelKey: MODEL_KEY, dim: 768 }] }) };
			}
			return { ok: true, json: async () => ({ results: similarResults }) };
		})
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function similarCall(): string {
	const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
	const match = calls.map((call) => String(call[0])).find((url) => url.includes('/similar?'));
	return match ?? '';
}

describe('SimilarImagesPanel', () => {
	it('fetches neighbours for the selected model and shows their scores', async () => {
		const { getByText } = render(SimilarImagesPanel, { props: { imageId: 'img-1' } });

		await vi.waitFor(() => expect(getByText('0.812')).toBeTruthy());
		expect(similarCall()).toContain('/api/images/img-1/similar?');
		expect(similarCall()).toContain(`modelKey=${MODEL_KEY}`);
	});

	it('shows the empty state when the image has no vector', async () => {
		similarResults = [];
		const { getByText } = render(SimilarImagesPanel, { props: { imageId: 'img-3' } });

		await vi.waitFor(() => expect(getByText(/No similar images yet/)).toBeTruthy());
	});
});
