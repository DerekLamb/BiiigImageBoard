/**
 * Video Processor Service
 *
 * Separate background path for `type: 'video'` documents. Videos use ffmpeg
 * instead of sharp and have different failure modes, so they are queued and
 * marked independently from `imageProcessor` (which handles images only).
 *
 * Failure marker: `processFailed.videoThumbnail` (a present key keeps the
 * video out of the queue). Clear it to retry after replacing/fixing a file.
 */

import { ImageModel, type AppImageData } from '$lib/server/models/imageModel';
import { imageService } from '$lib/server/services/imageService';
import type { BatchProcessingResult, TaskQueueStats } from './types';

// Video thumbnail generation is ffmpeg work; keep concurrency lower than images.
const BATCH_SIZE = 2;
const BATCH_DELAY_MS = 100;

export interface VideoProcessingTask {
	imageId: string;
	needsThumbnail: boolean;
}

class VideoProcessor {
	private stats: TaskQueueStats = {
		pending: 0,
		running: 0,
		completed: 0,
		failed: 0
	};

	private isProcessing = false;

	/**
	 * Get current processing statistics
	 */
	getStats(): TaskQueueStats {
		return { ...this.stats };
	}

	/**
	 * Check if processor is currently running
	 */
	isActive(): boolean {
		return this.isProcessing;
	}

	/**
	 * Find videos that need processing (missing thumbnails). Videos with a
	 * terminal `processFailed.videoThumbnail` marker are skipped.
	 */
	async findVideosNeedingProcessing(limit = 100): Promise<VideoProcessingTask[]> {
		const videos = await ImageModel.findImages(
			{
				type: 'video',
				'processFailed.videoThumbnail': { $exists: false },
				$or: [{ thumbnailPath: { $exists: false } }, { thumbnailPath: '' }, { thumbnailPath: null }]
			},
			limit,
			0
		);

		return videos.map((video) => ({
			imageId: video._id,
			needsThumbnail: true
		}));
	}

	private async recordFailure(video: AppImageData, message: string): Promise<void> {
		const processFailed = { ...(video.processFailed ?? {}), videoThumbnail: message };
		try {
			await ImageModel.updateImage(video._id, 'processFailed', processFailed);
		} catch (markerError) {
			// Marker bookkeeping must not mask the original failure.
			console.error('Failed to record processFailed.videoThumbnail:', markerError);
		}
	}

	/**
	 * Process a single video - currently only thumbnail generation.
	 */
	private async processVideo(
		video: AppImageData,
		task: VideoProcessingTask
	): Promise<{ success: boolean; error?: string }> {
		if (!task.needsThumbnail) {
			return { success: true };
		}

		try {
			const generated = await imageService.updateVideoThumbnail(video, false);
			if (generated === false) {
				const message = 'video thumbnail generation failed (see server logs)';
				await this.recordFailure(video, message);
				return { success: false, error: message };
			}
			return { success: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.recordFailure(video, message);
			return { success: false, error: `Video thumbnail failed: ${message}` };
		}
	}

	private async processBatch(
		videos: AppImageData[],
		tasks: VideoProcessingTask[]
	): Promise<Array<{ imageId: string; success: boolean; error?: string }>> {
		return Promise.all(
			videos.map(async (video) => {
				const task = tasks.find((t) => t.imageId === video._id);
				if (!task) {
					return { imageId: video._id, success: false, error: 'Task not found' };
				}
				const result = await this.processVideo(video, task);
				return { imageId: video._id, ...result };
			})
		);
	}

	// Serializes processing runs so concurrent triggers (upload + maintenance)
	// queue behind the active run instead of overlapping.
	private processingQueue: Promise<unknown> = Promise.resolve();

	/**
	 * Main processing function - processes all videos needing attention in batches.
	 * Concurrent calls are serialized through an internal queue.
	 */
	processAllVideos(
		onProgress?: (stats: TaskQueueStats) => void,
		limit = 100
	): Promise<BatchProcessingResult> {
		const run = this.processingQueue.then(() => this.runProcessing(onProgress, limit));
		this.processingQueue = run.catch(() => undefined); // keep the queue alive
		return run;
	}

	private async runProcessing(
		onProgress?: (stats: TaskQueueStats) => void,
		limit = 100
	): Promise<BatchProcessingResult> {
		this.isProcessing = true;
		this.stats = { pending: 0, running: 0, completed: 0, failed: 0 };

		const result: BatchProcessingResult = {
			total: 0,
			successful: 0,
			failed: 0,
			errors: []
		};

		try {
			const tasks = await this.findVideosNeedingProcessing(limit);
			this.stats.pending = tasks.length;
			result.total = tasks.length;

			for (let i = 0; i < tasks.length; i += BATCH_SIZE) {
				const batchTasks = tasks.slice(i, i + BATCH_SIZE);
				const videoIds = batchTasks.map((t) => t.imageId);
				const videos = await Promise.all(videoIds.map((id) => ImageModel.getImageById(id)));
				const validVideos = videos.filter((video): video is AppImageData => video !== null);

				this.stats.pending -= batchTasks.length;
				this.stats.running += batchTasks.length;

				const batchResults = await this.processBatch(validVideos, batchTasks);

				for (const batchResult of batchResults) {
					if (batchResult.success) {
						this.stats.completed++;
						result.successful++;
					} else {
						this.stats.failed++;
						result.failed++;
						if (batchResult.error) {
							result.errors.push({
								imageId: batchResult.imageId,
								error: batchResult.error
							});
						}
					}
				}

				this.stats.running = 0;

				if (onProgress) {
					onProgress({ ...this.stats });
				}

				if (i + BATCH_SIZE < tasks.length) {
					await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
				}
			}
		} finally {
			this.isProcessing = false;
		}

		return result;
	}

	/**
	 * Process a specific video by ID.
	 */
	async processVideoById(videoId: string): Promise<{ success: boolean; error?: string }> {
		const video = await ImageModel.getImageById(videoId);
		if (!video) {
			return { success: false, error: 'Video not found' };
		}
		if (video.type !== 'video') {
			return { success: false, error: 'Not a video; images are handled by the image processor' };
		}

		const needsThumbnail = !video.thumbnailPath && !video.processFailed?.videoThumbnail;
		if (!needsThumbnail) {
			return { success: true };
		}

		return this.processVideo(video, { imageId: videoId, needsThumbnail });
	}
}

// Export singleton instance
export const videoProcessor = new VideoProcessor();
