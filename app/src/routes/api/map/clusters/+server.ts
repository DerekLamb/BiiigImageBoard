import { json, type RequestHandler } from '@sveltejs/kit';
import { DEFAULT_MODEL_KEY } from '$lib/server/services/embedding/modelRegistry';
import { MapModel } from '$lib/server/models/mapModel';
import { serializeCluster } from '../_serialize';

/**
 * GET /api/map/clusters?modelKey=
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const modelKey = url.searchParams.get('modelKey') ?? DEFAULT_MODEL_KEY;
	const clusters = await MapModel.getClusters(modelKey);
	return json({ clusters: clusters.map(serializeCluster) });
};
