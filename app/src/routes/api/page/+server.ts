import { json, redirect } from '@sveltejs/kit';
import { ImageModel } from '$lib/server/models/imageModel';
import { parseSearchQuery } from '$lib/searchQuery';
import { buildImageFilter } from '$lib/server/searchFilter';
import type { RequestHandler } from './$types';

/**
 * GET /api/page - paginated image listing with the same stackable tag/prompt
 * search syntax as /posts. Accepts `search` (free-form parser), plus legacy
 * repeated `tags` / `notag` parameters.
 */
export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) {
		throw redirect(307, '/login');
	}

	try {
		const limit = parseInt(url.searchParams.get('limit') || '20', 10);
		let skip = parseInt(url.searchParams.get('skip') || '0', 10);
		const tags = url.searchParams.getAll('tags').filter(Boolean);
		const notag = url.searchParams.getAll('notag').filter(Boolean);
		const imageId = url.searchParams.get('imageId');
		const search = url.searchParams.get('search') || '';

		const parsed = parseSearchQuery(search);
		const filter = buildImageFilter([...tags, ...parsed.include], [...notag, ...parsed.exclude]);

		const totalImages = await ImageModel.countFilteredImages(filter);

		// skip set by imageId position if contained
		if (imageId) {
			const image = await ImageModel.getImageById(imageId);
			if (image) {
				const count = await ImageModel.countFilteredImages({
					...filter,
					uploadDate: { $gt: image.uploadDate }
				});
				skip = Math.floor(count / limit) * limit;
			}
		}

		const images = await ImageModel.findImages(filter, limit, skip);
		const totalPages = Math.max(1, Math.ceil(totalImages / limit));

		return json({
			success: true,
			images,
			pagination: {
				total: totalImages,
				totalPages,
				currentPage: Math.floor(skip / limit) + 1,
				limit,
				skip
			}
		});
	} catch (error) {
		console.error('Error in page API:', error);
		return json({ success: false, error: 'Failed to fetch page data' }, { status: 500 });
	}
};
