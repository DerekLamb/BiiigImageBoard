import { json, error } from '@sveltejs/kit';
import imageController from '$lib/server/controllers/imageController';
import { ImageModel } from '$lib/server/models/imageModel';

/**
 * Bulk delete. Accepts `{ imageIds: string[] }`; the older single-image
 * `{ imageId }` shape is still honoured so existing callers keep working.
 *
 * Deletion is soft: files move to `trash/<id>/` and the whole batch can be
 * undone with `POST /api/review/restore`.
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

		const images = [];
		const missing: string[] = [];

		for (const id of imageIds) {
			const image = await ImageModel.getImageById(id);
			if (image) {
				images.push(image);
			} else {
				missing.push(id);
			}
		}

		if (images.length === 0) {
			return json({ success: false, error: 'No matching images found' }, { status: 404 });
		}

		const result = await imageController.deleteImage(images);

		return json({
			...result,
			// Ids that no longer exist are reported separately so the client can
			// drop them from its list without showing a failure toast.
			missing
		});
	} catch (e: any) {
		console.error('Review delete error:', e);
		return json({ success: false, error: e.message || 'Delete failed' }, { status: 500 });
	}
}
