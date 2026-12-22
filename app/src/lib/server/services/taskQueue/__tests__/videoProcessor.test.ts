import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the processor's dependencies so the separate video queue and its
// terminal failure markers can be exercised without Mongo or ffmpeg.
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

const mockUpdateVideoThumbnail = vi.fn();
vi.mock('$lib/server/services/imageService', () => ({
	imageService: {
		updateVideoThumbnail: (...args: unknown[]) => mockUpdateVideoThumbnail(...args)
	}
}));

import { videoProcessor } from '$lib/server/services/taskQueue/videoProcessor';

function videoDoc(overrides: Record<string, unknown> = {}) {
	return {
		_id: 'vid1',
		type: 'video',
		imagePath: 'images/vid1.webm',
		uploadDate: '123',
		tags: [],
		group: [],
		thumbnailPath: '',
		...overrides
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mockUpdateImage.mockResolvedValue({ success: true });
	mockUpdateVideoThumbnail.mockResolvedValue(true);
});

describe('videoProcessor queue selection', () => {
	it('selects only videos missing thumbnails without a terminal failure marker', async () => {
		mockFindImages.mockResolvedValue([videoDoc(), videoDoc({ _id: 'vid2' })]);

		const tasks = await videoProcessor.findVideosNeedingProcessing(50);

		expect(mockFindImages).toHaveBeenCalledTimes(1);
		const [filter, limit, skip] = mockFindImages.mock.calls[0];
		expect(filter).toMatchObject({
			type: 'video',
			'processFailed.videoThumbnail': { $exists: false }
		});
		expect(filter.$or).toEqual([
			{ thumbnailPath: { $exists: false } },
			{ thumbnailPath: '' },
			{ thumbnailPath: null }
		]);
		expect(limit).toBe(50);
		expect(skip).toBe(0);
		expect(tasks).toEqual([
			{ imageId: 'vid1', needsThumbnail: true },
			{ imageId: 'vid2', needsThumbnail: true }
		]);
	});
});

describe('videoProcessor failure marking', () => {
	it('records processFailed.videoThumbnail when generation returns false', async () => {
		const video = videoDoc();
		mockGetImageById.mockResolvedValue(video);
		mockUpdateVideoThumbnail.mockResolvedValue(false);

		const result = await videoProcessor.processVideoById('vid1');

		expect(result.success).toBe(false);
		expect(result.error).toContain('video thumbnail generation failed');
		expect(mockUpdateImage).toHaveBeenCalledWith('vid1', 'processFailed', {
			videoThumbnail: 'video thumbnail generation failed (see server logs)'
		});
	});

	it('records processFailed.videoThumbnail when the stage throws', async () => {
		const video = videoDoc();
		mockGetImageById.mockResolvedValue(video);
		mockUpdateVideoThumbnail.mockRejectedValue(new Error('ffmpeg crash'));

		const result = await videoProcessor.processVideoById('vid1');

		expect(result.success).toBe(false);
		expect(result.error).toContain('ffmpeg crash');
		expect(mockUpdateImage).toHaveBeenCalledWith('vid1', 'processFailed', {
			videoThumbnail: 'ffmpeg crash'
		});
	});

	it('preserves existing marker fields when recording a video failure', async () => {
		mockGetImageById.mockResolvedValue(
			videoDoc({ processFailed: { thumbnail: 'legacy marker' } })
		);
		mockUpdateVideoThumbnail.mockResolvedValue(false);

		await videoProcessor.processVideoById('vid1');

		expect(mockUpdateImage).toHaveBeenCalledWith(
			'vid1',
			'processFailed',
			expect.objectContaining({
				thumbnail: 'legacy marker',
				videoThumbnail: expect.any(String)
			})
		);
	});

	it('does not retry a video already marked processFailed.videoThumbnail', async () => {
		mockGetImageById.mockResolvedValue(
			videoDoc({ processFailed: { videoThumbnail: 'previous failure' } })
		);

		const result = await videoProcessor.processVideoById('vid1');

		expect(result.success).toBe(true);
		expect(mockUpdateVideoThumbnail).not.toHaveBeenCalled();
		expect(mockUpdateImage).not.toHaveBeenCalled();
	});

	it('does not process image documents', async () => {
		mockGetImageById.mockResolvedValue(videoDoc({ type: 'image' }));

		const result = await videoProcessor.processVideoById('img1');

		expect(result.success).toBe(false);
		expect(result.error).toContain('Not a video');
		expect(mockUpdateVideoThumbnail).not.toHaveBeenCalled();
	});
});

describe('videoProcessor processing', () => {
	it('generates a thumbnail and does not mark a successful video failed', async () => {
		const video = videoDoc();
		mockGetImageById.mockResolvedValue(video);

		const result = await videoProcessor.processVideoById('vid1');

		expect(result.success).toBe(true);
		expect(mockUpdateVideoThumbnail).toHaveBeenCalledWith(video, false);
		expect(mockUpdateImage).not.toHaveBeenCalled();
	});

	it('processes queued videos in batches and reports totals', async () => {
		mockFindImages.mockResolvedValue([videoDoc(), videoDoc({ _id: 'vid2' })]);
		mockGetImageById.mockImplementation(async (id: string) =>
			videoDoc({ _id: id })
		);
		mockUpdateVideoThumbnail.mockResolvedValue(true);

		const result = await videoProcessor.processAllVideos();

		expect(result).toMatchObject({ total: 2, successful: 2, failed: 0 });
		expect(mockUpdateVideoThumbnail).toHaveBeenCalledTimes(2);
		expect(videoProcessor.isActive()).toBe(false);
	});
});