/**
 * Image Processing API Endpoint
 * Provides endpoints to trigger and monitor batch image processing
 */

import { json, type RequestHandler } from '@sveltejs/kit';
import { imageProcessor } from '$lib/server/services/taskQueue/imageProcessor';
import { videoProcessor } from '$lib/server/services/taskQueue/videoProcessor';
import { isAdmin } from '$lib/auth';

/**
 * GET /api/process
 * Get current processing statistics and status
 * Requires an authenticated session.
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	try {
		const stats = imageProcessor.getStats();
		const isActive = imageProcessor.isActive();

		return json({
			success: true,
			data: {
				isProcessing: isActive,
				stats,
				video: {
					isProcessing: videoProcessor.isActive(),
					stats: videoProcessor.getStats()
				}
			}
		});
	} catch (error) {
		console.error('Error getting processing stats:', error);
		return json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};

/**
 * POST /api/process
 * Trigger batch processing of images or videos
 * Body: { action: 'start' | 'status', target?: 'images' | 'videos', limit?: number }
 * Requires an authenticated session; 'start' requires the admin role.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) {
		return json({ success: false, error: 'Unauthorized' }, { status: 401 });
	}

	if (!isAdmin(locals.user)) {
		return json({ success: false, error: 'Forbidden' }, { status: 403 });
	}

	try {
		const body = await request.json();
		const { action, target = 'images', limit = 100 } = body;

		if (target !== 'images' && target !== 'videos') {
			return json(
				{ success: false, error: 'Invalid target. Use "images" or "videos"' },
				{ status: 400 }
			);
		}

		if (action === 'start') {
			// Check if already processing
			if (target === 'videos') {
				if (videoProcessor.isActive()) {
					return json(
						{
							success: false,
							error: 'Video processing already in progress'
						},
						{ status: 409 }
					);
				}

				videoProcessor
					.processAllVideos(
						(stats) => {
							console.log('Video processing progress:', stats);
						},
						limit
					)
					.then((result) => {
						console.log('Video processing complete:', result);
					})
					.catch((error) => {
						console.error('Video processing error:', error);
					});

				return json({
					success: true,
					message: 'Video processing started',
					data: { limit, target }
				});
			}

			if (imageProcessor.isActive()) {
				return json(
					{
						success: false,
						error: 'Processing already in progress'
					},
					{ status: 409 }
				);
			}

			// Start processing asynchronously (don't await)
			imageProcessor
				.processAllImages(
					(stats) => {
						console.log('Processing progress:', stats);
					},
					limit
				)
				.then((result) => {
					console.log('Processing complete:', result);
				})
				.catch((error) => {
					console.error('Processing error:', error);
				});

			return json({
				success: true,
				message: 'Processing started',
				data: { limit, target }
			});
		}

		if (action === 'status') {
			if (target === 'videos') {
				return json({
					success: true,
					data: {
						isProcessing: videoProcessor.isActive(),
						stats: videoProcessor.getStats(),
						target
					}
				});
			}
			return json({
				success: true,
				data: {
					isProcessing: imageProcessor.isActive(),
					stats: imageProcessor.getStats(),
					target
				}
			});
		}

		return json(
			{
				success: false,
				error: 'Invalid action. Use "start" or "status"'
			},
			{ status: 400 }
		);
	} catch (error) {
		console.error('Error in processing endpoint:', error);
		return json(
			{
				success: false,
				error: error instanceof Error ? error.message : 'Unknown error'
			},
			{ status: 500 }
		);
	}
};
