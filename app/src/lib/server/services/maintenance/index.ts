import { env } from '$env/dynamic/private';
import { MaintenanceModel } from '$lib/server/models/maintenanceModel';
import { imageProcessor } from '$lib/server/services/taskQueue/imageProcessor';
import { videoProcessor } from '$lib/server/services/taskQueue/videoProcessor';
import { runTrashPurge, trashPurgeIntervalMs } from '$lib/server/services/trashPurge';
import {
	EmbeddingJobConflictError,
	startEmbeddingJob
} from '$lib/server/services/embedding/embeddingJob';
import { MapJobConflictError, startMapJob } from '$lib/server/services/embedding/mapJob';
import {
	MaintenanceRunConflictError,
	MaintenanceScheduler,
	MaintenanceTaskNotFoundError,
	type MaintenanceTask,
	type MaintenanceTaskStatus,
	type StartedMaintenanceRun
} from './scheduler';

/** Heavy maintenance tasks default to manual-only (0) until configured. */
function intervalMinutes(name: string): number {
	const minutes = Number(env[name]);
	return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}

const trashPurgeTask: MaintenanceTask = {
	name: 'trash_purge',
	description: 'Permanently remove trashed images older than TRASH_RETENTION_DAYS.',
	scheduleMs: () => trashPurgeIntervalMs(),
	async run() {
		const result = await runTrashPurge();
		if (!result) {
			return { skipped: true, reason: 'purge already running or failed (see server logs)' };
		}
		return { purged: result.purged, failed: result.failed };
	}
};

const imageProcessingTask: MaintenanceTask = {
	name: 'image_processing',
	description: 'Backfill thumbnails, extracted prompts and dHashes for images missing them.',
	scheduleMs: () => intervalMinutes('IMAGE_PROCESSING_INTERVAL_MINUTES'),
	async run() {
		if (imageProcessor.isActive()) {
			return { skipped: true, reason: 'image processing is already running' };
		}
		const result = await imageProcessor.processAllImages();
		return {
			total: result.total,
			successful: result.successful,
			failed: result.failed
		};
	}
};

const videoProcessingTask: MaintenanceTask = {
	name: 'video_processing',
	description: 'Backfill thumbnails for video documents missing them.',
	scheduleMs: () => intervalMinutes('VIDEO_PROCESSING_INTERVAL_MINUTES'),
	async run() {
		if (videoProcessor.isActive()) {
			return { skipped: true, reason: 'video processing is already running' };
		}
		const result = await videoProcessor.processAllVideos();
		return {
			total: result.total,
			successful: result.successful,
			failed: result.failed
		};
	}
};

const embeddingIncrementalTask: MaintenanceTask = {
	name: 'embedding_incremental',
	description:
		'Embed new or changed images for the default model (incremental dirty rule; CPU-friendly).',
	scheduleMs: () => intervalMinutes('EMBEDDING_INCREMENTAL_INTERVAL_MINUTES'),
	async run() {
		try {
			const { jobId, completed } = await startEmbeddingJob({ mode: 'incremental' });
			const job = await completed;
			if (job.status === 'failed') {
				throw new Error(job.error || 'embedding job failed');
			}
			if (job.status === 'cancelled') {
				return { skipped: true, reason: 'embedding job was cancelled' };
			}
			return {
				jobId,
				status: job.status,
				processed: job.processed,
				failed: job.failed,
				stats: job.stats ?? {}
			};
		} catch (error) {
			if (error instanceof EmbeddingJobConflictError) {
				return { skipped: true, reason: error.message };
			}
			throw error;
		}
	}
};

const mapPlaceTask: MaintenanceTask = {
	name: 'map_place',
	description: 'Place newly embedded images onto the existing map without a full refit.',
	scheduleMs: () => intervalMinutes('MAP_PLACE_INTERVAL_MINUTES'),
	async run() {
		try {
			const { jobId, completed } = await startMapJob({ mode: 'place' });
			const job = await completed;
			if (job.status === 'failed') {
				throw new Error(job.error || 'map job failed');
			}
			if (job.status === 'cancelled') {
				return { skipped: true, reason: 'map job was cancelled' };
			}
			return {
				jobId,
				status: job.status,
				processed: job.processed,
				stats: job.stats ?? {}
			};
		} catch (error) {
			if (error instanceof MapJobConflictError) {
				return { skipped: true, reason: error.message };
			}
			throw error;
		}
	}
};

export const maintenanceTasks: MaintenanceTask[] = [
	trashPurgeTask,
	imageProcessingTask,
	videoProcessingTask,
	embeddingIncrementalTask,
	mapPlaceTask
];

export const maintenanceScheduler = new MaintenanceScheduler({
	store: MaintenanceModel,
	tasks: maintenanceTasks
});

export function fireMaintenanceTask(
	task: string,
	trigger: 'manual' | 'schedule' | 'boot' = 'manual'
): Promise<StartedMaintenanceRun> {
	return maintenanceScheduler.fire(task, trigger);
}

export function listMaintenanceStatuses(): Promise<MaintenanceTaskStatus[]> {
	return maintenanceScheduler.listStatuses();
}

export function listMaintenanceRuns(limit = 50) {
	return MaintenanceModel.listRuns({ limit });
}

export {
	MaintenanceRunConflictError,
	MaintenanceTaskNotFoundError,
	type MaintenanceTaskStatus,
	type StartedMaintenanceRun
};

const bootstrapState = globalThis as typeof globalThis & {
	__bibMaintenanceSchedulerStarted?: boolean;
};

/**
 * Wire-in point for hooks.server.ts. HMR-safe via the globalThis flag, and
 * non-blocking: scheduler startup only arms timers and clears stale runs.
 */
export function bootstrapMaintenance(): void {
	if (bootstrapState.__bibMaintenanceSchedulerStarted) return;
	bootstrapState.__bibMaintenanceSchedulerStarted = true;
	maintenanceScheduler.start();
}

export function stopMaintenanceScheduler(): void {
	maintenanceScheduler.stop();
	bootstrapState.__bibMaintenanceSchedulerStarted = false;
}
