import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { ImageModel } from '$lib/server/models/imageModel';
import { TagModel } from '$lib/server/models/tagModel';
import { GroupModel } from '$lib/server/models/groupModel';
import { EmbeddingModel } from '$lib/server/models/embeddingModel';
import { MapModel } from '$lib/server/models/mapModel';
import { listEmbeddingModels } from '$lib/server/services/embedding/modelRegistry';

/**
 * GET /api/ai
 * Read-only overview of the library for a machine client: counts, embedding
 * coverage per model, and map fit metadata. Bearer-token guarded and disabled
 * unless AI_API_ENABLED + a strong AI_API_TOKEN are configured.
 */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	try {
		const models = listEmbeddingModels();
		const [totalImages, images, videos, tags, groups] = await Promise.all([
			ImageModel.countFilteredImages({}),
			ImageModel.countFilteredImages({ type: 'image' }),
			ImageModel.countFilteredImages({ type: 'video' }),
			TagModel.getAll(),
			GroupModel.getGroupCount()
		]);

		const embeddings = await Promise.all(
			models.map(async (model) => ({
				modelKey: model.modelKey,
				dim: model.dim,
				embedded: await EmbeddingModel.countForModel(model.modelKey)
			}))
		);
		const maps = await Promise.all(
			models.map(async (model) => {
				const meta = await MapModel.getMeta(model.modelKey);
				return {
					modelKey: model.modelKey,
					fitted: Boolean(meta),
					fittedAt: meta?.fittedAt ?? null,
					pointCount: meta?.pointCount ?? 0,
					clusterCount: meta?.clusterCount ?? 0,
					noiseCount: meta?.noiseCount ?? 0
				};
			})
		);

		return aiJson({
			generatedAt: new Date().toISOString(),
			counts: {
				totalImages,
				images,
				videos,
				tags: tags.length,
				groups
			},
			embeddings,
			maps
		});
	} catch (error) {
		console.error('AI overview failed:', error);
		return aiError(500, 'Overview failed');
	}
};
