import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { ImageModel } from '$lib/server/models/imageModel';
import { EmbeddingModel } from '$lib/server/models/embeddingModel';
import { MapModel } from '$lib/server/models/mapModel';
import { listEmbeddingModels } from '$lib/server/services/embedding/modelRegistry';

/**
 * GET /api/ai/images/[id]
 * Full image document plus which model embeddings and map points exist for it.
 */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	const id = event.params.id;
	if (!id) return aiError(400, 'Image id is required');

	try {
		const image = await ImageModel.getImageById(id);
		if (!image) return aiError(404, 'Image not found');

		const models = listEmbeddingModels();
		const [embeddingRows, mapPoints] = await Promise.all([
			Promise.all(
				models.map(async (model) => {
					const row = await EmbeddingModel.getByImageId(id, model.modelKey);
					if (!row) return null;
					return {
						modelKey: row.modelKey,
						dim: row.dim,
						updatedAt: row.updatedAt,
						sourceMtimeMs: row.sourceMtimeMs,
						sourceSize: row.sourceSize
					};
				})
			),
			MapModel.getPointsForImage(id)
		]);

		const media = `/api/ai/images/${encodeURIComponent(id)}/media`;
		return aiJson({
			image: {
				...image,
				media: {
					original: media,
					preview: image.previewPath ? `${media}?variant=preview` : null,
					thumbnail: image.thumbnailPath ? `${media}?variant=thumb` : null
				}
			},
			embeddings: embeddingRows.filter((row) => row !== null),
			mapPoints: mapPoints.map((point) => ({
				modelKey: point.modelKey,
				imageId: point.imageId,
				x: point.x,
				y: point.y,
				clusterId: point.clusterId,
				density: point.density,
				isNoise: point.isNoise,
				updatedAt: point.updatedAt
			}))
		});
	} catch (error) {
		console.error('AI image detail failed:', error);
		return aiError(500, 'Image detail failed');
	}
};
