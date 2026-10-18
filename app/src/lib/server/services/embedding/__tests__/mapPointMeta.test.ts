import { describe, expect, it, vi } from 'vitest';
import {
	chunkItems,
	createPointMetaLoader,
	deriveGenerationMeta,
	toPointMeta,
	type PointImageSource
} from '$lib/server/services/embedding/mapPointMeta';
import type { AppImageData } from '$lib/server/models/imageModel';

function image(overrides: Partial<AppImageData>): AppImageData {
	return {
		_id: 'img-1',
		type: 'image',
		originalName: 'a.png',
		sanitizedFilename: 'a.png',
		imagePath: 'images/a.png',
		uploadDate: '1700000000000',
		group: [],
		tags: [],
		...overrides
	};
}

describe('deriveGenerationMeta', () => {
	it('reads a Model: checkpoint and Lora: lines', () => {
		expect(
			deriveGenerationMeta([
				'Steps: 20',
				'Model: flux1-dev.safetensors',
				'Lora: add_detail (0.8)',
				'LoRA: night'
			])
		).toEqual({ checkpoint: 'flux1-dev.safetensors', loras: ['add_detail (0.8)', 'night'] });
	});

	it('accepts Checkpoint: and is case-insensitive', () => {
		expect(deriveGenerationMeta(['checkpoint: sd_xl_base_1.0', 'lora: film'])).toEqual({
			checkpoint: 'sd_xl_base_1.0',
			loras: ['film']
		});
	});

	it('keeps the first checkpoint when several are present', () => {
		expect(deriveGenerationMeta(['Model: first', 'Model: second']).checkpoint).toBe('first');
	});

	it('ignores Model hash and blank lines', () => {
		expect(deriveGenerationMeta(['Model hash: abc123', 'Model: real', ''])).toEqual({
			checkpoint: 'real',
			loras: []
		});
	});

	it('returns null/[] without metadata', () => {
		expect(deriveGenerationMeta(undefined)).toEqual({ checkpoint: null, loras: [] });
		expect(deriveGenerationMeta([])).toEqual({ checkpoint: null, loras: [] });
		expect(deriveGenerationMeta(null)).toEqual({ checkpoint: null, loras: [] });
	});

	it('returns null/[] when no checkpoint or lora line matches', () => {
		expect(deriveGenerationMeta(['Steps: 20', 'Sampler: Euler'])).toEqual({
			checkpoint: null,
			loras: []
		});
	});
});

describe('toPointMeta', () => {
	it('projects upload date, thumbnail and generation metadata', () => {
		expect(
			toPointMeta(
				image({
					uploadDate: '1700000000000',
					thumbnailPath: 'thumb/a.jpg',
					embPrompt: { source: 'a1111', positive: [], negative: [], metadata: ['Model: m'] }
				})
			)
		).toEqual({
			uploadDate: '1700000000000',
			checkpoint: 'm',
			loras: [],
			thumbnailPath: 'thumb/a.jpg'
		});
	});

	it('falls back to nulls for an image without a thumbnail or prompt', () => {
		expect(toPointMeta(image({}))).toEqual({
			uploadDate: '1700000000000',
			checkpoint: null,
			loras: [],
			thumbnailPath: null
		});
	});
});

describe('chunkItems', () => {
	it('splits items into consecutive batches', () => {
		expect(chunkItems([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
		expect(chunkItems([], 2)).toEqual([]);
	});

	it('rejects a non-positive size', () => {
		expect(() => chunkItems([1], 0)).toThrow(/positive integer/);
	});
});

describe('createPointMetaLoader', () => {
	it('deduplicates ids, looks them up in chunks and maps by imageId', async () => {
		const getImagesByIds = vi.fn(async (ids: string[]) =>
			ids.map((id) => image({ _id: id, uploadDate: `date-${id}` }))
		);
		const source: PointImageSource = { getImagesByIds };
		const load = createPointMetaLoader(source, 2);

		const result = await load([
			{ imageId: 'a' },
			{ imageId: 'b' },
			{ imageId: 'a' },
			{ imageId: 'c' }
		]);

		expect(getImagesByIds).toHaveBeenCalledTimes(2);
		expect(getImagesByIds).toHaveBeenNthCalledWith(1, ['a', 'b']);
		expect(getImagesByIds).toHaveBeenNthCalledWith(2, ['c']);
		expect([...result.keys()]).toEqual(['a', 'b', 'c']);
		expect(result.get('a')?.uploadDate).toBe('date-a');
	});

	it('omits points whose image row is gone', async () => {
		const load = createPointMetaLoader({ getImagesByIds: async () => [] }, 10);
		const result = await load([{ imageId: 'gone' }]);
		expect(result.size).toBe(0);
	});
});
