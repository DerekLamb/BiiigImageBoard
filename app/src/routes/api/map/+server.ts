import { json, type RequestHandler } from '@sveltejs/kit';
import { DEFAULT_MODEL_KEY } from '$lib/server/services/embedding/modelRegistry';
import { createPointMetaLoader } from '$lib/server/services/embedding/mapPointMeta';
import { ImageModel } from '$lib/server/models/imageModel';
import { MapModel } from '$lib/server/models/mapModel';
import {
	serializeCluster,
	serializeMeta,
	serializePoint,
	serializePointWithMeta
} from './_serialize';

/**
 * GET /api/map?modelKey=&include=meta
 * Returns `{ meta, clusters, points }` for the model. Before the first refit the
 * meta is null and the lists are empty (an unfitted map is a valid state).
 *
 * `include=meta` adds per-point `uploadDate`/`checkpoint`/`loras`/`thumbnailPath`
 * (joined from the image documents) for the map overlays; the default shape is
 * unchanged.
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const modelKey = url.searchParams.get('modelKey') ?? DEFAULT_MODEL_KEY;
	const includeMeta = url.searchParams.get('include') === 'meta';
	const meta = await MapModel.getMeta(modelKey);
	if (!meta) {
		return json({ meta: null, clusters: [], points: [] });
	}

	const [clusters, points] = await Promise.all([
		MapModel.getClusters(modelKey),
		MapModel.getPoints(modelKey)
	]);

	const serializedClusters = clusters.map(serializeCluster);
	if (!includeMeta) {
		return json({
			meta: serializeMeta(meta),
			clusters: serializedClusters,
			points: points.map(serializePoint)
		});
	}

	const metaById = await createPointMetaLoader(ImageModel)(points);
	return json({
		meta: serializeMeta(meta),
		clusters: serializedClusters,
		points: points.map((point) =>
			serializePointWithMeta(point, metaById.get(point.imageId) ?? null)
		)
	});
};
