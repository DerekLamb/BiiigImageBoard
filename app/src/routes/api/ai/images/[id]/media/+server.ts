import fs from 'node:fs/promises';
import path from 'node:path';
import type { RequestHandler } from './$types';
import { aiError, aiMediaHeaders, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { ImageModel } from '$lib/server/models/imageModel';

const ALLOWED_DIRS = ['images/', 'thumb/', 'preview/'];

function contentTypeFor(filePath: string): string {
	switch (path.extname(filePath).toLowerCase()) {
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg';
		case '.png':
			return 'image/png';
		case '.webp':
			return 'image/webp';
		case '.gif':
			return 'image/gif';
		case '.mp4':
			return 'video/mp4';
		case '.webm':
			return 'video/webm';
		default:
			return 'application/octet-stream';
	}
}

/**
 * GET /api/ai/images/[id]/media?variant=original|preview|thumb
 * Streams the actual image/content bytes for a model to look at. Resolves the
 * file path from the DB document (never from the URL) and confines it to the
 * images/thumb/preview directories.
 */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	const id = event.params.id;
	if (!id) return aiError(400, 'Image id is required');

	const variant = event.url.searchParams.get('variant') ?? 'original';
	if (variant !== 'original' && variant !== 'preview' && variant !== 'thumb') {
		return aiError(400, 'variant must be "original", "preview" or "thumb"');
	}

	try {
		const image = await ImageModel.getImageById(id);
		if (!image) return aiError(404, 'Image not found');

		const relativePath =
			variant === 'preview'
				? image.previewPath
				: variant === 'thumb'
					? image.thumbnailPath
					: image.imagePath;
		if (!relativePath) return aiError(404, `No ${variant} file for this image`);

		const root = path.resolve(process.cwd());
		const resolved = path.resolve(root, relativePath);
		const relativeToRoot = path.relative(root, resolved).split(path.sep).join('/');
		if (
			resolved !== root &&
			resolved.startsWith(root + path.sep) &&
			ALLOWED_DIRS.some((dir) => relativeToRoot.startsWith(dir)) &&
			!relativeToRoot.includes('..')
		) {
			const buffer = await fs.readFile(resolved);
			return new Response(new Uint8Array(buffer), {
				headers: aiMediaHeaders({
					'Content-Type': contentTypeFor(resolved),
					'Content-Length': String(buffer.length)
				})
			});
		}
		return aiError(404, 'Media not found');
	} catch (error: unknown) {
		if ((error as { code?: string })?.code === 'ENOENT') {
			return aiError(404, 'Media not found');
		}
		console.error('AI media read failed:', error);
		return aiError(500, 'Media read failed');
	}
};
