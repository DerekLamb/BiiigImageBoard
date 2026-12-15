import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TagModel } from '../tagModel';
import * as db from '$lib/db.server';

// Mock the imageCollection
vi.mock('$lib/db.server', () => ({
	imageCollection: {
		distinct: vi.fn(),
		aggregate: vi.fn()
	}
}));

describe('TagModel', () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	describe('getAll', () => {
		it('should return all non-empty tags', async () => {
			// Mock implementation for the distinct method
			const mockTags = ['tag1', 'tag2', '', null, 'tag3'];
			vi.mocked(db.imageCollection.distinct).mockResolvedValue(mockTags);

			// Call the method being tested
			const result = await TagModel.getAll();

			// Assertions
			expect(db.imageCollection.distinct).toHaveBeenCalledWith('tags');
			expect(result).toEqual(['tag1', 'tag2', 'tag3']);
			expect(result).not.toContain('');
			expect(result).not.toContain(null);
		});

		it('should return an empty array when no tags exist', async () => {
			// Mock implementation for empty tags
			vi.mocked(db.imageCollection.distinct).mockResolvedValue([]);

			// Call the method being tested
			const result = await TagModel.getAll();

			// Assertions
			expect(db.imageCollection.distinct).toHaveBeenCalledWith('tags');
			expect(result).toEqual([]);
		});

		it('should handle errors from database', async () => {
			// Mock implementation to throw an error
			vi.mocked(db.imageCollection.distinct).mockRejectedValue(new Error('Database error'));

			// Call the method and expect it to reject
			await expect(TagModel.getAll()).rejects.toThrow('Database error');
			expect(db.imageCollection.distinct).toHaveBeenCalledWith('tags');
		});
	});

	describe('getCounts', () => {
		it('returns tags with counts sorted by the aggregation pipeline', async () => {
			vi.mocked(db.imageCollection.aggregate).mockReturnValue({
				toArray: vi.fn().mockResolvedValue([
					{ _id: 'cat', count: 12 },
					{ _id: 'dog', count: 3 }
				])
			} as never);

			const result = await TagModel.getCounts();

			expect(result).toEqual([
				{ tag: 'cat', count: 12 },
				{ tag: 'dog', count: 3 }
			]);
			expect(db.imageCollection.aggregate).toHaveBeenCalledTimes(1);
			const pipeline = vi.mocked(db.imageCollection.aggregate).mock.calls[0][0] as unknown[];
			expect(JSON.stringify(pipeline)).toContain('$group');
		});
	});

	describe('getPromptCounts', () => {
		it('aggregates positive prompt terms and enforces the word limit', async () => {
			vi.mocked(db.imageCollection.aggregate).mockReturnValue({
				toArray: vi.fn().mockResolvedValue([
					{ _id: 'masterpiece', count: 20 },
					{ _id: 'long hair', count: 8 }
				])
			} as never);

			const result = await TagModel.getPromptCounts(2);

			expect(result).toEqual([
				{ tag: 'masterpiece', count: 20 },
				{ tag: 'long hair', count: 8 }
			]);
			const pipeline = JSON.stringify(vi.mocked(db.imageCollection.aggregate).mock.calls[0][0]);
			expect(pipeline).toContain('embPrompt.positive');
			expect(pipeline).toContain('regexFindAll');
			expect(pipeline).toContain('"$lte":2');
		});
	});
});
