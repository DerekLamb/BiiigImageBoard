import type { MapClusterDoc, MapMetaDoc, MapPointDoc } from '$lib/server/models/mapModel';
import type { MapPointMeta } from '$lib/server/services/embedding/mapPointMeta';

/** JSON-safe view of a stored map point (drops storage-only fields). */
export function serializePoint(point: MapPointDoc) {
	return {
		imageId: point.imageId,
		x: point.x,
		y: point.y,
		clusterId: point.clusterId,
		density: point.density,
		isNoise: point.isNoise
	};
}

/**
 * Map point plus the overlay metadata joined from the image document
 * (`GET /api/map?include=meta`). Missing images serialise as null/[] so the
 * client never sees `undefined`.
 */
export function serializePointWithMeta(point: MapPointDoc, meta: MapPointMeta | null) {
	return {
		...serializePoint(point),
		uploadDate: meta?.uploadDate ?? null,
		checkpoint: meta?.checkpoint ?? null,
		loras: meta?.loras ?? [],
		thumbnailPath: meta?.thumbnailPath ?? null
	};
}

/** JSON-safe view of a stored cluster. */
export function serializeCluster(cluster: MapClusterDoc) {
	return {
		clusterId: cluster.clusterId,
		label: cluster.label,
		terms: cluster.terms,
		size: cluster.size,
		centroid: cluster.centroid,
		coverImageIds: cluster.coverImageIds
	};
}

/** JSON-safe view of the model meta. */
export function serializeMeta(meta: MapMetaDoc) {
	return {
		modelKey: meta.modelKey,
		dim: meta.dim,
		fittedAt: meta.fittedAt,
		params: meta.params,
		pointCount: meta.pointCount,
		clusterCount: meta.clusterCount,
		noiseCount: meta.noiseCount
	};
}
