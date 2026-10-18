import { Binary } from 'mongodb';
import { EmbeddingModel, type EmbeddingStore } from '$lib/server/models/embeddingModel';
import {
	MapModel,
	type MapClusterInput,
	type MapMetaInput,
	type MapPointInput,
	type MapStore
} from '$lib/server/models/mapModel';
import {
	JobModel,
	isDuplicateKeyError,
	type JobDoc,
	type JobListFilter,
	type JobStore
} from '$lib/server/models/jobModel';
import { EmbeddingServiceClient } from './serviceClient';
import { DEFAULT_MODEL_KEY, getEmbeddingModelDescriptor } from './modelRegistry';
import type { MapFitParams, MapFitResponse, MapFitMode, MapFitRequest } from './types';

export interface MapFitClient {
	mapFit(input: MapFitRequest): Promise<MapFitResponse>;
}

export interface MapJobRunnerDeps {
	jobs: JobStore;
	embeddings: Pick<EmbeddingStore, 'getAllForModel'>;
	maps: MapStore;
	mapClient: MapFitClient;
}

export interface StartMapJobInput {
	modelKey?: string;
	mode: MapFitMode;
	params?: MapFitParams;
}

export interface StartedMapJob {
	jobId: string;
	completed: Promise<JobDoc>;
}

export interface MapRunnerStatus {
	isActive: boolean;
	activeJobs: { modelKey: string; jobId: string }[];
}

/** A caller/parameter error; the route maps this to HTTP 400. */
export class MapJobValidationError extends Error {
	readonly status = 400;
	constructor(message: string) {
		super(message);
		this.name = 'MapJobValidationError';
	}
}

/** A running job or a place without a fitted map; the route maps this to HTTP 409. */
export class MapJobConflictError extends Error {
	readonly status = 409;
	constructor(message: string) {
		super(message);
		this.name = 'MapJobConflictError';
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function binaryToBuffer(value: Binary): Buffer {
	return Buffer.isBuffer(value.buffer) ? value.buffer : Buffer.from(value.buffer);
}

function validateFitParams(params: MapFitParams | undefined): void {
	if (params === undefined) return;
	if (typeof params !== 'object' || params === null || Array.isArray(params)) {
		throw new MapJobValidationError('params must be an object');
	}
	const positiveIntegerKeys: (keyof MapFitParams)[] = [
		'n_neighbors',
		'cluster_dim',
		'min_cluster_size',
		'density_k'
	];
	for (const key of positiveIntegerKeys) {
		const value = params[key];
		if (value !== undefined && (!Number.isInteger(value) || (value as number) <= 0)) {
			throw new MapJobValidationError(`${key} must be a positive integer`);
		}
	}
	if (params.seed !== undefined && (!Number.isInteger(params.seed) || params.seed < 0)) {
		throw new MapJobValidationError('seed must be a non-negative integer');
	}
	if (
		params.min_dist !== undefined &&
		(typeof params.min_dist !== 'number' || !(params.min_dist >= 0))
	) {
		throw new MapJobValidationError('min_dist must be a non-negative number');
	}
}

/**
 * Map job runner.
 *
 * `refit` reads the whole model fit from the sidecar and *replaces* the stored
 * points/clusters/meta. `place` sends only the images that have an embedding but
 * no map point yet, then upserts the returned points and folds the deltas into
 * the cluster sizes and meta counts. One runner per `(type, modelKey)` is
 * enforced with an in-process lock plus a persisted `status: 'running'` guard.
 * Both modes are idempotent, so a re-claimed `running` job simply re-runs.
 */
export class MapJobRunner {
	private readonly deps: MapJobRunnerDeps;
	private readonly active = new Map<string, string>();

	constructor(deps: MapJobRunnerDeps) {
		this.deps = deps;
	}

	private keyFor(modelKey: string): string {
		return `map:${modelKey}`;
	}

	getStatus(): MapRunnerStatus {
		return {
			isActive: this.active.size > 0,
			activeJobs: [...this.active.entries()].map(([key, jobId]) => ({
				modelKey: key.slice('map:'.length),
				jobId
			}))
		};
	}

	isActive(): boolean {
		return this.active.size > 0;
	}

	async start(input: StartMapJobInput): Promise<StartedMapJob> {
		if (input.mode !== 'refit' && input.mode !== 'place') {
			throw new MapJobValidationError(
				`mode must be "refit" or "place", received ${String(input.mode)}`
			);
		}
		validateFitParams(input.params);

		const modelKey = input.modelKey ?? DEFAULT_MODEL_KEY;
		try {
			getEmbeddingModelDescriptor(modelKey);
		} catch (error) {
			throw new MapJobValidationError(errorMessage(error));
		}

		const key = this.keyFor(modelKey);
		if (this.active.has(key)) {
			throw new MapJobConflictError(`A map job is already running for ${modelKey}`);
		}
		const running = await this.deps.jobs.listJobs({
			type: 'map',
			modelKey,
			status: 'running',
			limit: 1
		});
		if (running.length > 0) {
			throw new MapJobConflictError(`A map job is already running for ${modelKey}`);
		}

		if (input.mode === 'place') {
			const meta = await this.deps.maps.getMeta(modelKey);
			if (!meta) {
				throw new MapJobConflictError(`No fitted map for ${modelKey}; run a refit first`);
			}
		}

		const params: Record<string, unknown> = { mode: input.mode };
		if (input.params) params.fitParams = input.params;
		let job: JobDoc;
		try {
			job = await this.deps.jobs.createJob({ type: 'map', modelKey, params });
		} catch (error) {
			// The unique pending/running lease rejects the loser of a concurrent
			// start that slipped past the in-process and status checks.
			if (isDuplicateKeyError(error)) {
				throw new MapJobConflictError(`A map job is already running for ${modelKey}`);
			}
			throw error;
		}
		return this.launch(job);
	}

	private launch(job: JobDoc): StartedMapJob {
		const jobId = job._id.toString();
		const key = this.keyFor(job.modelKey);
		this.active.set(key, jobId);

		const completed = this.runJob(job)
			.catch((error) => this.failJob(job, error))
			.finally(() => {
				this.active.delete(key);
			});
		return { jobId, completed };
	}

	async runJob(job: JobDoc): Promise<JobDoc> {
		const jobId = job._id.toString();
		const mode: MapFitMode = job.params?.mode === 'place' ? 'place' : 'refit';
		const fitParams = (job.params?.fitParams as MapFitParams | undefined) ?? undefined;

		const claimed = await this.deps.jobs.claimJob(jobId);
		if (!claimed) {
			return (await this.deps.jobs.getJob(jobId)) ?? job;
		}

		const startedAt = claimed.startedAt ?? new Date().toISOString();
		const current = await this.deps.jobs.updateJob(jobId, { status: 'running', startedAt });
		const base = current ?? claimed;

		try {
			if (mode === 'place') {
				return await this.runPlace(base, fitParams);
			}
			return await this.runRefit(base, fitParams);
		} catch (error) {
			return this.failJob(base, error);
		}
	}

	private async runRefit(job: JobDoc, fitParams: MapFitParams | undefined): Promise<JobDoc> {
		const jobId = job._id.toString();
		const modelKey = job.modelKey;
		const dim = getEmbeddingModelDescriptor(modelKey).dim;

		const documents = await this.deps.embeddings.getAllForModel(modelKey);
		await this.deps.jobs.updateJob(jobId, { total: documents.length });

		const response = await this.deps.mapClient.mapFit({
			modelKey,
			mode: 'refit',
			params: fitParams
		});

		const now = new Date().toISOString();
		const points: MapPointInput[] = response.points.map((point) => ({
			modelKey,
			imageId: point.image_id,
			x: point.x,
			y: point.y,
			clusterId: point.cluster_id,
			density: point.density,
			isNoise: point.is_noise,
			updatedAt: now
		}));
		const clusters: MapClusterInput[] = response.clusters.map((cluster) => ({
			modelKey,
			clusterId: cluster.cluster_id,
			label: cluster.label,
			terms: cluster.terms,
			size: cluster.size,
			centroid: cluster.centroid,
			coverImageIds: cluster.cover_image_ids,
			updatedAt: now
		}));
		const meta: MapMetaInput = {
			modelKey,
			dim,
			fittedAt: response.fitted_at,
			params: response.meta.params,
			pointCount: response.meta.point_count,
			clusterCount: response.meta.cluster_count,
			noiseCount: response.meta.noise_count
		};
		await this.deps.maps.replaceForModel(modelKey, { meta, points, clusters });

		return this.finish(job, 'completed', {
			total: points.length,
			processed: points.length,
			stats: { points: points.length, clusters: clusters.length, noise: response.meta.noise_count }
		});
	}

	private async runPlace(job: JobDoc, fitParams: MapFitParams | undefined): Promise<JobDoc> {
		const jobId = job._id.toString();
		const modelKey = job.modelKey;

		const existing = await this.deps.maps.getPoints(modelKey);
		const mapped = new Set(existing.map((point) => point.imageId));
		const documents = await this.deps.embeddings.getAllForModel(modelKey);
		const newDocuments = documents
			.filter((document) => !mapped.has(document.imageId))
			.sort((left, right) =>
				left.imageId < right.imageId ? -1 : left.imageId > right.imageId ? 1 : 0
			);

		await this.deps.jobs.updateJob(jobId, { total: newDocuments.length });
		if (newDocuments.length === 0) {
			return this.finish(job, 'completed', {
				total: 0,
				processed: 0,
				stats: { points: 0, clusters: 0, noise: 0 }
			});
		}

		const response = await this.deps.mapClient.mapFit({
			modelKey,
			mode: 'place',
			params: fitParams,
			newImages: newDocuments.map((document) => ({
				id: document.imageId,
				vectorFp16B64: binaryToBuffer(document.vector).toString('base64')
			}))
		});

		const now = new Date().toISOString();
		const points: MapPointInput[] = response.points.map((point) => ({
			modelKey,
			imageId: point.image_id,
			x: point.x,
			y: point.y,
			clusterId: point.cluster_id,
			density: point.density,
			isNoise: point.is_noise,
			updatedAt: now
		}));
		await this.deps.maps.upsertPoints(points);

		// Recompute sizes/counts from the stored points instead of accumulating
		// deltas: a retried or interrupted place (upsert is idempotent) would
		// otherwise double-count, and a deleted row would leave meta adrift.
		const allPoints = await this.deps.maps.getPoints(modelKey);
		const sizeByCluster = new Map<number, number>();
		for (const point of allPoints) {
			sizeByCluster.set(point.clusterId, (sizeByCluster.get(point.clusterId) ?? 0) + 1);
		}

		const currentClusters = await this.deps.maps.getClusters(modelKey);
		const currentById = new Map(currentClusters.map((cluster) => [cluster.clusterId, cluster]));
		const responseById = new Map(response.clusters.map((cluster) => [cluster.cluster_id, cluster]));

		const clusterIds = new Set<number>([
			...currentById.keys(),
			...responseById.keys(),
			...sizeByCluster.keys()
		]);
		const clusterUpdates: MapClusterInput[] = [];
		for (const clusterId of clusterIds) {
			const current = currentById.get(clusterId);
			const fromResponse = responseById.get(clusterId);
			clusterUpdates.push({
				modelKey,
				clusterId,
				label:
					fromResponse?.label ??
					current?.label ??
					(clusterId === -1 ? 'Noise' : `Group ${clusterId}`),
				terms: fromResponse?.terms ?? current?.terms ?? [],
				size: sizeByCluster.get(clusterId) ?? 0,
				centroid: fromResponse?.centroid ?? current?.centroid ?? [],
				coverImageIds: fromResponse?.cover_image_ids ?? current?.coverImageIds ?? [],
				updatedAt: now
			});
		}
		await this.deps.maps.upsertClusters(clusterUpdates);

		const meta = await this.deps.maps.getMeta(modelKey);
		const noiseCount = sizeByCluster.get(-1) ?? 0;
		const clusterCount = [...sizeByCluster.keys()].filter((id) => id !== -1).length;
		if (meta) {
			await this.deps.maps.upsertMeta({
				modelKey,
				dim: meta.dim,
				fittedAt: meta.fittedAt,
				params: meta.params,
				pointCount: allPoints.length,
				clusterCount,
				noiseCount
			});
		}

		return this.finish(job, 'completed', {
			total: newDocuments.length,
			processed: response.points.length,
			stats: {
				points: response.points.length,
				clusters: clusterUpdates.length,
				noise: response.points.filter((point) => point.is_noise).length
			}
		});
	}

	private async finish(
		job: JobDoc,
		status: 'completed' | 'cancelled',
		progress: { total: number; processed: number; stats: Record<string, unknown> }
	): Promise<JobDoc> {
		const updated = await this.deps.jobs.updateJob(job._id.toString(), {
			status,
			total: progress.total,
			processed: progress.processed,
			stats: progress.stats,
			completedAt: new Date().toISOString()
		});
		return updated ?? job;
	}

	private async failJob(job: JobDoc, error: unknown): Promise<JobDoc> {
		const message = errorMessage(error);
		console.error(`Map job ${job._id.toString()} failed: ${message}`);
		const updated = await this.deps.jobs.updateJob(job._id.toString(), {
			status: 'failed',
			error: message,
			completedAt: new Date().toISOString()
		});
		return updated ?? job;
	}

	async cancel(jobId: string): Promise<JobDoc | null> {
		const job = await this.deps.jobs.getJob(jobId);
		if (!job) return null;
		if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
			return job;
		}
		return this.deps.jobs.updateJob(jobId, {
			status: 'cancelled',
			completedAt: new Date().toISOString()
		});
	}

	async resumeInterruptedJobs(): Promise<number> {
		const resumable = await this.deps.jobs.findResumable();
		let resumed = 0;
		for (const job of resumable) {
			if (job.type !== 'map') continue;
			const key = this.keyFor(job.modelKey);
			if (this.active.has(key)) continue;
			this.launch(job);
			resumed += 1;
		}
		return resumed;
	}
}

export const mapJobRunner = new MapJobRunner({
	jobs: JobModel,
	embeddings: EmbeddingModel,
	maps: MapModel,
	mapClient: new EmbeddingServiceClient()
});

export function startMapJob(input: StartMapJobInput): Promise<StartedMapJob> {
	return mapJobRunner.start(input);
}

export function cancelMapJob(jobId: string): Promise<JobDoc | null> {
	return mapJobRunner.cancel(jobId);
}

export function getMapJob(jobId: string): Promise<JobDoc | null> {
	return JobModel.getJob(jobId);
}

export function listMapJobs(filter?: JobListFilter): Promise<JobDoc[]> {
	return JobModel.listJobs(filter);
}

export function getMapRunnerStatus(): MapRunnerStatus {
	return mapJobRunner.getStatus();
}

export function resumeInterruptedMapJobs(): Promise<number> {
	return mapJobRunner.resumeInterruptedJobs();
}

// HMR-safe resume bootstrap, matching the embedding job runner.
const bootstrapState = globalThis as typeof globalThis & {
	__bibMapResumeStarted?: boolean;
};

export function bootstrapMapJobs(): void {
	if (bootstrapState.__bibMapResumeStarted) return;
	bootstrapState.__bibMapResumeStarted = true;
	void resumeInterruptedMapJobs().catch((error) => {
		console.error('Failed to resume map jobs:', errorMessage(error));
	});
}
