import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the processor's dependencies so queue selection and failure marking
// can be exercised without Mongo, sharp, or ffmpeg.
const mockFindImages = vi.fn();
const mockGetImageById = vi.fn();
const mockUpdateImage = vi.fn();

vi.mock('$lib/server/models/imageModel', () => ({
	ImageModel: {
		findImages: (...args: unknown[]) => mockFindImages(...args),
		getImageById: (...args: unknown[]) => mockGetImageById(...args),
		updateImage: (...args: unknown[]) => mockUpdateImage(...args)
	}
}));

const mockRead = vi.fn();
vi.mock('$lib/server/models/fileModel', () => ({
	FileModel: { read: (...args: unknown[]) => mockRead(...args) }
}));

const mockUpdateThumbnail = vi.fn();
const mockUpdateVideoThumbnail = vi.fn();
vi.mock('$lib/server/services/imageService', () => ({
	imageService: {
		updateThumbnail: (...args: unknown[]) => mockUpdateThumbnail(...args),
		updateVideoThumbnail: (...args: unknown[]) => mockUpdateVideoThumbnail(...args)
	}
}));

const mockDhash = vi.fn();
vi.mock('$lib/server/services/perceptualHash', () => ({
	dhash: (...args: unknown[]) => mockDhash(...args)
}));

vi.mock('$lib/ExtractPrompt', () => ({
	default: vi.fn(() => null)
}));

import { imageProcessor } from '$lib/server/services/taskQueue/imageProcessor';

function imageDoc(overrides: Record<string, unknown> = {}) {
	return {
		_id: 'img1',
		type: 'image',
		imagePath: 'images/img1.png',
		uploadDate: '123',
		tags: [],
		group: [],
		...overrides
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mockUpdateImage.mockResolvedValue({ success: true });
	mockRead.mockResolvedValue(Buffer.from('fake-image-bytes'));
	mockDhash.mockResolvedValue('abc123');
	mockUpdateThumbnail.mockResolvedValue(undefined);
});

describe('imageProcessor queue selection', () => {
	it('excludes permanently failed files from the thumbnail and dHash queues', async () => {
		mockFindImages.mockResolvedValue([]);
		await imageProcessor.findImagesNeedingProcessing(100);

		// Every selection query must be image-only and exclude files whose
		// stage already failed (thumbnail queue, prompt queue, dHash queue).
		const queries = JSON.stringify(mockFindImages.mock.calls);
		expect(mockFindImages).toHaveBeenCalledTimes(3);
		expect(queries).toContain('processFailed.thumbnail');
		expect(queries).toContain('processFailed.dhash');
		expect(queries).toContain('promptScan');
		for (const [filter] of mockFindImages.mock.calls) {
			expect((filter as Record<string, unknown>).type).toBe('image');
		}
	});

	it('does not handle video documents', async () => {
		mockGetImageById.mockResolvedValue(imageDoc({ type: 'video', imagePath: 'images/v.webm' }));

		const result = await imageProcessor.processImageById('vid1');

		expect(result.success).toBe(false);
		expect(mockUpdateThumbnail).not.toHaveBeenCalled();
		expect(mockUpdateVideoThumbnail).not.toHaveBeenCalled();
	});

	it('respects processFailed markers in per-image processing', async () => {
		mockGetImageById.mockResolvedValue(
			imageDoc({
				thumbnailPath: '',
				dhash: '',
				processFailed: { thumbnail: 'libpng read error' }
			})
		);
		const result = await imageProcessor.processImageById('img1');
		// Thumbnail is marked failed permanently: only dHash should run.
		expect(mockUpdateThumbnail).not.toHaveBeenCalled();
		expect(mockDhash).toHaveBeenCalled();
		expect(result.success).toBe(true);
	});
});

describe('imageProcessor failure marking', () => {
	it('records a terminal marker when thumbnail generation fails', async () => {
		mockGetImageById.mockResolvedValue(imageDoc({ thumbnailPath: '', dhash: 'x' }));
		// The real service reports failure by returning false (it logs the
		// underlying error itself) rather than throwing.
		mockUpdateThumbnail.mockResolvedValue(false);

		const result = await imageProcessor.processImageById('img1');

		expect(result.success).toBe(false);
		expect(mockUpdateImage).toHaveBeenCalledWith(
			'img1',
			'processFailed',
			expect.objectContaining({ thumbnail: expect.stringContaining('thumbnail generation failed') })
		);
	});

	it('records a terminal marker when the thumbnail stage throws', async () => {
		mockGetImageById.mockResolvedValue(imageDoc({ thumbnailPath: '', dhash: 'x' }));
		mockUpdateThumbnail.mockRejectedValue(new Error('libpng read error'));

		const result = await imageProcessor.processImageById('img1');

		expect(result.success).toBe(false);
		expect(mockUpdateImage).toHaveBeenCalledWith('img1', 'processFailed', {
			thumbnail: 'libpng read error'
		});
	});

	it('keeps both stage markers when thumbnail and dHash both fail', async () => {
		mockGetImageById.mockResolvedValue(imageDoc({ thumbnailPath: '', dhash: '' }));
		mockUpdateThumbnail.mockRejectedValue(new Error('thumbnail boom'));
		mockDhash.mockRejectedValue(new Error('dhash boom'));

		await imageProcessor.processImageById('img1');

		const markerCalls = mockUpdateImage.mock.calls.filter(([id, prop]) => prop === 'processFailed');
		expect(markerCalls.length).toBeGreaterThan(0);
		// The last write must contain BOTH markers (no clobbering).
		const last = markerCalls[markerCalls.length - 1][2] as Record<string, string>;
		expect(last).toEqual({ thumbnail: 'thumbnail boom', dhash: 'dhash boom' });
	});

	it('marks prompt-scan terminal when the file has no extractable prompt', async () => {
		mockGetImageById.mockResolvedValue(imageDoc());
		// promptDecode mock returns null -> no prompt found

		await imageProcessor.processImageById('img1');

		expect(mockUpdateImage).toHaveBeenCalledWith('img1', 'promptScan', {
			at: expect.any(String),
			found: false
		});
	});
});