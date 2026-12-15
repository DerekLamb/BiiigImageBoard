import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { GroupModel } from '$lib/server/models/groupModel';

/** GET /api/ai/groups — all groups (with child image ids). */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	try {
		const groups = await GroupModel.getAllGroups();
		return aiJson({
			groups: (groups as Array<Record<string, unknown>>).map((group) => ({
				...group,
				_id: String(group._id)
			}))
		});
	} catch (error) {
		console.error('AI groups failed:', error);
		return aiError(500, 'Groups failed');
	}
};
