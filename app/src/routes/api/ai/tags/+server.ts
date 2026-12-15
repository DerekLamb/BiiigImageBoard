import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { TagModel } from '$lib/server/models/tagModel';

/** GET /api/ai/tags — all distinct image tags. */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	try {
		const tags = await TagModel.getAll();
		return aiJson({ tags: [...tags].sort((a, b) => String(a).localeCompare(String(b))) });
	} catch (error) {
		console.error('AI tags failed:', error);
		return aiError(500, 'Tags failed');
	}
};
