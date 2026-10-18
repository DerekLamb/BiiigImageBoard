import { json, type RequestHandler } from '@sveltejs/kit';
import { DEFAULT_MODEL_KEY } from '$lib/server/services/embedding/modelRegistry';
import {
	parseSearchInteger,
	similarImages,
	SearchUnavailableError,
	SearchValidationError
} from '$lib/server/services/embedding/searchService';

/**
 * GET /api/images/[id]/similar?modelKey=&limit=&offset=
 * Returns `{ modelKey, imageId, results }`; any logged-in user may load it.
 * An image without a vector for the model yields an empty (200) result set -
 * "not embedded yet" is a valid state, not a 404.
 */
export const GET: RequestHandler = async ({ params, url, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const imageId = params.id;
	if (!imageId) {
		return json({ error: 'Image id is required' }, { status: 400 });
	}

	const modelKey = url.searchParams.get('modelKey') ?? DEFAULT_MODEL_KEY;
	const limit = parseSearchInteger(url.searchParams.get('limit'));
	const offset = parseSearchInteger(url.searchParams.get('offset'));

	try {
		const results = await similarImages(imageId, modelKey, limit, offset);
		return json({ modelKey, imageId, results });
	} catch (error) {
		if (error instanceof SearchValidationError) {
			return json({ error: error.message }, { status: error.status });
		}
		if (error instanceof SearchUnavailableError) {
			return json({ error: 'Embedding service unavailable' }, { status: error.status });
		}
		console.error('Similar images search failed:', error);
		return json({ error: 'Search failed' }, { status: 500 });
	}
};
