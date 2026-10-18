import { browser } from '$app/environment';
import { writable } from 'svelte/store';

/** Selected embedding model, persisted so a return visit keeps the same space. */
const STORAGE_KEY = 'embeddingModelKey';

/**
 * The `model_key` the map, semantic search and similar-images views query.
 * `null` means "not resolved yet": `EmbeddingModelSelect` fills it from
 * `GET /api/embedding/models` (or this fallback when that call fails).
 */
export const FALLBACK_MODEL_KEY = 'embeddinggemma-2_vis280_d768';

function readStoredModelKey(): string | null {
	if (!browser) return null;
	const stored = localStorage.getItem(STORAGE_KEY);
	return stored && stored.trim() !== '' ? stored : null;
}

const store = writable<string | null>(readStoredModelKey());

export const embeddingModelKey = {
	subscribe: store.subscribe,
	set(modelKey: string) {
		if (browser) localStorage.setItem(STORAGE_KEY, modelKey);
		store.set(modelKey);
	}
};

/**
 * Build a query string for the embedding APIs. `modelKey` is only sent when a
 * model is resolved, so the server default applies otherwise.
 */
export function embeddingQuery(
	modelKey: string | null,
	extra: Record<string, string | number> = {}
): string {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(extra)) {
		params.set(key, String(value));
	}
	if (modelKey) params.set('modelKey', modelKey);
	return params.toString();
}
