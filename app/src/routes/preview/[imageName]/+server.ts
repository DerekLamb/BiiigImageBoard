import { fileController } from '$lib/server/controllers/fileController.js';
import { error } from '@sveltejs/kit';
import path from 'path';

/**
 * Serves pre-generated 720 px previews from `preview/`.
 *
 * Mirrors `/thumb/[imageName]`: no database hit, no resizing. Generation happens
 * ahead of time (`scripts/backfill-previews.mjs`), so this route must stay
 * dumb — a grid may request a preview that was never generated and has to fall
 * back to the thumbnail without anything here being clever.
 *
 * A 404 is answered with `no-store` so the browser does not remember the miss
 * once the backfill has filled the gap.
 */
export async function GET({ params, locals }) {
	if (!locals.user) {
		error(401, 'Unauthorized');
	}

	if (!params.imageName) {
		error(400, 'invalid preview request');
	}

	const imageBuffer = await fileController.getPreviewFile(params.imageName);
	if (!imageBuffer) {
		return new Response('Preview not generated', {
			status: 404,
			headers: { 'Cache-Control': 'no-store' }
		});
	}

	const imageType = path.extname(params.imageName).substring(1);
	// Uint8Array rather than the Buffer itself: SvelteKit's Response typing does
	// not accept Node's Buffer as BodyInit.
	return new Response(new Uint8Array(imageBuffer), {
		headers: {
			'Content-Type': `image/${imageType}`,
			'Cache-Control': 'max-age=31536000, immutable'
		}
	});
}
