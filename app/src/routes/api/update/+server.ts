import { json, error } from '@sveltejs/kit';
import { BatchService } from '$lib/server/services/batchService';

/**
 * POST /api/update
 * Legacy batch endpoint used by /postsDynamic.
 * Body: { action: 'deleteImages', imageIds?: string[], images?: [{_id}] }
 */
export async function POST({ request, locals }: { request: Request; locals: { user: any } }) {
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}

	try {
		const body = await request.json();
		if (body?.action !== 'deleteImages') {
			return json({ success: false, error: `Unknown action: ${body?.action}` }, { status: 400 });
		}

		const imageIds: string[] = Array.isArray(body.imageIds)
			? body.imageIds.map(String)
			: Array.isArray(body.images)
				? body.images.map((image: { _id?: unknown }) => String(image?._id ?? '')).filter(Boolean)
				: [];

		if (imageIds.length === 0) {
			return json({ success: false, error: 'Missing imageIds' }, { status: 400 });
		}

		const result = await new BatchService().deleteImages(imageIds);
		return json(result, { status: result.success ? 200 : 500 });
	} catch (e: any) {
		console.error('Update API error:', e);
		return json({ success: false, error: e.message || 'Update failed' }, { status: 500 });
	}
}
