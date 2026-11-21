import { json, error } from '@sveltejs/kit';
import imageController from '$lib/server/controllers/imageController';

/**
 * Undo a soft delete. Accepts `{ imageIds: string[] }`.
 *
 * Restores the files from `trash/<id>/` and re-inserts the doc snapshot taken
 * at delete time, so ids, tags, prompts and upload dates all come back intact.
 */
export async function POST({ request, locals }: { request: Request; locals: { user: any } }) {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	try {
		const body = await request.json();
		const imageIds: string[] = Array.isArray(body.imageIds)
			? body.imageIds
			: body.imageId
				? [body.imageId]
				: [];

		if (imageIds.length === 0) {
			return json({ success: false, error: 'Missing imageIds' }, { status: 400 });
		}

		const result = await imageController.restoreImage(imageIds);
		return json(result);
	} catch (e: any) {
		console.error('Review restore error:', e);
		return json({ success: false, error: e.message || 'Restore failed' }, { status: 500 });
	}
}
