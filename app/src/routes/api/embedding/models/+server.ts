import { json, type RequestHandler } from '@sveltejs/kit';
import { listEmbeddingModels } from '$lib/server/services/embedding/modelRegistry';

/**
 * GET /api/embedding/models
 * List the embedding model descriptors available to the registry.
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	return json({ models: listEmbeddingModels() });
};
