import type { RequestHandler } from './$types';
import { aiError, aiJson, guardAiRequest } from '$lib/server/services/ai/aiApi';
import { ImageModel, type AppImageData } from '$lib/server/models/imageModel';

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 100;
const MAX_OFFSET = 1_000_000;

function parseInteger(raw: string | null): number | undefined {
	if (raw === null || raw === '') return undefined;
	const value = Number(raw);
	return Number.isInteger(value) ? value : Number.NaN;
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withMedia(image: AppImageData) {
	const id = encodeURIComponent(String(image._id));
	const media = `/api/ai/images/${id}/media`;
	return {
		...image,
		media: {
			original: media,
			preview: image.previewPath ? `${media}?variant=preview` : null,
			thumbnail: image.thumbnailPath ? `${media}?variant=thumb` : null
		}
	};
}

/**
 * GET /api/ai/images?tag=&notag=&type=&q=&sort=&limit=&offset=
 * Read-only paginated image metadata listing.
 */
export const GET: RequestHandler = async (event) => {
	const blocked = guardAiRequest(event);
	if (blocked) return blocked;

	const { url } = event;
	const limitRaw = parseInteger(url.searchParams.get('limit'));
	const offsetRaw = parseInteger(url.searchParams.get('offset'));
	const limit = limitRaw === undefined ? DEFAULT_LIMIT : limitRaw;
	const offset = offsetRaw === undefined ? 0 : offsetRaw;

	if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_LIMIT) {
		return aiError(400, `limit must be an integer between 1 and ${MAX_LIMIT}`);
	}
	if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
		return aiError(400, `offset must be an integer between 0 and ${MAX_OFFSET}`);
	}

	const type = url.searchParams.get('type');
	if (type !== null && type !== '' && type !== 'image' && type !== 'video') {
		return aiError(400, 'type must be "image" or "video"');
	}

	const filter: Record<string, unknown> = {};
	if (type === 'image' || type === 'video') filter.type = type;

	const tag = (url.searchParams.get('tag') ?? '').trim();
	const notag = (url.searchParams.get('notag') ?? '').trim();
	if (tag && notag) {
		filter.tags = { $all: [tag], $ne: notag };
	} else if (tag) {
		filter.tags = tag;
	} else if (notag) {
		filter.tags = { $ne: notag };
	}

	const q = (url.searchParams.get('q') ?? '').trim();
	if (q) {
		const regex = { $regex: escapeRegex(q), $options: 'i' };
		filter.$or = [{ originalName: regex }, { tags: regex }, { 'embPrompt.positive': regex }];
	}

	const sortParam = url.searchParams.get('sort') ?? 'newest';
	if (sortParam !== 'newest' && sortParam !== 'oldest') {
		return aiError(400, 'sort must be "newest" or "oldest"');
	}
	const sort: { uploadDate: 1 | -1 } =
		sortParam === 'oldest' ? { uploadDate: 1 } : { uploadDate: -1 };

	try {
		const [documents, total] = await Promise.all([
			ImageModel.findImages(filter, limit, offset, sort),
			ImageModel.countFilteredImages(filter)
		]);
		return aiJson({
			items: documents.map(withMedia),
			total,
			limit,
			offset,
			hasMore: offset + documents.length < total
		});
	} catch (error) {
		console.error('AI image listing failed:', error);
		return aiError(500, 'Image listing failed');
	}
};
