import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { DEFAULT_MODEL_KEY } from '$lib/server/services/embedding/modelRegistry';
import {
	parseSearchInteger,
	semanticSearch,
	SearchUnavailableError,
	SearchValidationError
} from '$lib/server/services/embedding/searchService';

/**
 * GET /api/ai/search?q=&modelKey=&limit=&offset=
 * Semantic search over the stored embeddings. Fails 503 when the embedding
 * sidecar/service is not reachable.
 */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	const modelKey = event.url.searchParams.get('modelKey') ?? DEFAULT_MODEL_KEY;
	const query = event.url.searchParams.get('q') ?? '';
	const limit = parseSearchInteger(event.url.searchParams.get('limit'));
	const offset = parseSearchInteger(event.url.searchParams.get('offset'));

	try {
		const results = await semanticSearch(query, modelKey, limit, offset);
		return aiJson({ modelKey, query, results });
	} catch (error) {
		if (error instanceof SearchValidationError) {
			return aiError(error.status, error.message);
		}
		if (error instanceof SearchUnavailableError) {
			return aiError(503, 'Embedding service unavailable');
		}
		console.error('AI semantic search failed:', error);
		return aiError(500, 'Search failed');
	}
};
