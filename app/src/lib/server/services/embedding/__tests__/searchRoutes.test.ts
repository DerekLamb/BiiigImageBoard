import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({ semanticSearch: vi.fn(), similarImages: vi.fn() }));

// The route only owns auth, query parsing and error mapping; mock the service
// so the test is hermetic (no Mongo, no sidecar, no SvelteKit boot).
vi.mock('$lib/server/services/embedding/searchService', () => {
	class SearchValidationError extends Error {
		readonly status = 400;
		constructor(message: string) {
			super(message);
			this.name = 'SearchValidationError';
		}
	}
	class SearchUnavailableError extends Error {
		readonly status: number;
		constructor(status: number, message: string) {
			super(message);
			this.name = 'SearchUnavailableError';
			this.status = status;
		}
	}
	return {
		semanticSearch: mocked.semanticSearch,
		similarImages: mocked.similarImages,
		parseSearchInteger: (raw: string | null) =>
			raw === null || raw === ''
				? undefined
				: Number.isFinite(Number(raw))
					? Number(raw)
					: Number.NaN,
		SearchValidationError,
		SearchUnavailableError
	};
});

import { GET as semanticGET } from '../../../../../routes/api/search/semantic/+server';
import { GET as similarGET } from '../../../../../routes/api/images/[id]/similar/+server';
import {
	SearchUnavailableError,
	SearchValidationError
} from '$lib/server/services/embedding/searchService';

function event(options: { url: string; id?: string; user?: unknown }) {
	return {
		url: new URL(options.url),
		params: { id: options.id },
		locals: { user: options.user }
	} as never as Parameters<typeof semanticGET>[0];
}

const user = { id: 'user-1' };

beforeEach(() => {
	mocked.semanticSearch.mockReset();
	mocked.similarImages.mockReset();
});

describe('GET /api/search/semantic', () => {
	it('rejects anonymous callers', async () => {
		const response = await semanticGET(
			event({ url: 'http://localhost/api/search/semantic?q=cat' })
		);
		expect(response.status).toBe(401);
	});

	it('returns the contract shape and forwards parsed paging', async () => {
		mocked.semanticSearch.mockResolvedValue([{ imageId: 'a', score: 1, image: { _id: 'a' } }]);
		const response = await semanticGET(
			event({
				url: 'http://localhost/api/search/semantic?q=cat&modelKey=embeddinggemma-2_vis16_d4&limit=5&offset=2',
				user
			})
		);

		expect(response.status).toBe(200);
		expect(mocked.semanticSearch).toHaveBeenCalledWith(
			'cat',
			'embeddinggemma-2_vis16_d4',
			Number(5),
			Number(2)
		);
		expect(await response.json()).toEqual({
			modelKey: 'embeddinggemma-2_vis16_d4',
			query: 'cat',
			results: [{ imageId: 'a', score: 1, image: { _id: 'a' } }]
		});
	});

	it('maps a validation error to 400', async () => {
		mocked.semanticSearch.mockRejectedValue(
			new SearchValidationError('q must be a non-empty string')
		);
		const response = await semanticGET(
			event({ url: 'http://localhost/api/search/semantic?q=', user })
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: 'q must be a non-empty string' });
	});

	it('maps a sidecar failure to 502 without leaking details', async () => {
		mocked.semanticSearch.mockRejectedValue(new SearchUnavailableError(502, 'boom'));
		const response = await semanticGET(
			event({ url: 'http://localhost/api/search/semantic?q=cat', user })
		);
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: 'Embedding service unavailable' });
	});
});

describe('GET /api/images/[id]/similar', () => {
	it('rejects anonymous callers', async () => {
		const response = await similarGET(
			event({ url: 'http://localhost/api/images/a/similar', id: 'a' })
		);
		expect(response.status).toBe(401);
	});

	it('returns the contract shape including the source imageId', async () => {
		mocked.similarImages.mockResolvedValue([]);
		const response = await similarGET(
			event({ url: 'http://localhost/api/images/a/similar', id: 'a', user })
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			modelKey: 'embeddinggemma-2_vis280_d768',
			imageId: 'a',
			results: []
		});
	});

	it('rejects a request without an image id', async () => {
		const response = await similarGET(event({ url: 'http://localhost/api/images//similar', user }));
		expect(response.status).toBe(400);
	});
});
