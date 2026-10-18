import { json, type RequestHandler } from '@sveltejs/kit';
import { DEFAULT_MODEL_KEY } from '$lib/server/services/embedding/modelRegistry';
import {
	parseSearchInteger,
	semanticSearch,
	SearchUnavailableError,
	SearchValidationError
} from '$lib/server/services/embedding/searchService';

/**
 * GET /api/search/semantic?q=&modelKey=&limit=&offset=
 * Returns `{ modelKey, query, results }`; any logged-in user may search.
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const modelKey = url.searchParams.get('modelKey') ?? DEFAULT_MODEL_KEY;
	const query = url.searchParams.get('q') ?? '';
	const limit = parseSearchInteger(url.searchParams.get('limit'));
	const offset = parseSearchInteger(url.searchParams.get('offset'));

	try {
		const results = await semanticSearch(query, modelKey, limit, offset);
		return json({ modelKey, query, results });
	} catch (error) {
		if (error instanceof SearchValidationError) {
			return json({ error: error.message }, { status: error.status });
		}
		if (error instanceof SearchUnavailableError) {
			return json({ error: 'Embedding service unavailable' }, { status: error.status });
		}
		console.error('Semantic search failed:', error);
		return json({ error: 'Search failed' }, { status: 500 });
	}
};
