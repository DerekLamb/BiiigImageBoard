import { Binary, ObjectId } from 'mongodb';
import { imageCollection } from '$lib/db.server';
import {
	EmbeddingModel,
	type EmbeddingDoc,
	type EmbeddingStore
} from '$lib/server/models/embeddingModel';
import {
	JobModel,
	isDuplicateKeyError,
	type JobDoc,
	type JobListFilter,
	type JobStore
} from '$lib/server/models/jobModel';
import { FileModel } from '$lib/server/models/fileModel';
import { stat as statFile } from 'fs/promises';
import { getEmbeddingModel, getEmbeddingModelDescriptor, DEFAULT_MODEL_KEY } from './modelRegistry';
import { encodeFp16 } from './fp16';
import type { EmbeddingModel as EmbeddingModelInterface } from './types';

export const DEFAULT_EMBEDDING_BATCH_SIZE = 8;

export type EmbeddingJobMode = 'incremental' | 'full';

export interface EmbeddingImageRef {
	_id: string;
	imagePath: string;
}

export interface EmbeddingFileStat {
	mtimeMs: number;
	size: number;
}

/** Pages `type: 'image'` records by a stable ascending `_id` key. */
export interface EmbeddingImageSource {
	/** Images with `_id` strictly greater than `afterId`; `null` starts at the beginning. */
	listImages(afterId: string | null, limit: number): Promise<EmbeddingImageRef[]>;
	countImages(): Promise<number>;
}

export interface EmbeddingFileReader {
	read(path: string): Promise<Buffer>;
	stat(path: string): EmbeddingFileStat | Promise<EmbeddingFileStat>;
}

export interface EmbeddingJobRunnerDeps {
	jobs: JobStore;
	embeddings: EmbeddingStore;
	images: EmbeddingImageSource;
	files: EmbeddingFileReader;
	getModel: (modelKey: string) => EmbeddingModelInterface;
	batchSize?: number;
}

export interface StartEmbeddingJobInput {
	modelKey?: string;
	mode: EmbeddingJobMode;
	limit?: number;
}

export interface StartedEmbeddingJob {
	jobId: string;
	completed: Promise<JobDoc>;
}

export interface EmbeddingRunnerStatus {
	isActive: boolean;
	activeJobs: { modelKey: string; jobId: string }[];
	batchSize: number;
}

export interface EmbeddingJobStats {
	embedded: number;
	skipped: number;
}

export class EmbeddingJobValidationError extends Error {
	readonly status = 400;
	constructor(message: string) {
		super(message);
		this.name = 'EmbeddingJobValidationError';
	}
}

export class EmbeddingJobConflictError extends Error {
	readonly status = 409;
	constructor(modelKey: string) {
		super(`An embedding job is already running for ${modelKey}`);
		this.name = 'EmbeddingJobConflictError';
	}
}

export function resolveEmbeddingBatchSize(): number {
	const raw = process.env.EMBEDDING_BATCH_SIZE;
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_EMBEDDING_BATCH_SIZE;
}

/**
 * Dirty rule: an image needs (re-)embedding when there is no stored row for the
 * model, or the file's mtime/size differ from what the row was built from.
 * `mode: 'full'` bypasses this and is handled by the caller.
 */
export function isEmbeddingDirty(
	existing: Pick<EmbeddingDoc, 'sourceMtimeMs' | 'sourceSize'> | null | undefined,
	stat: EmbeddingFileStat
): boolean {
	if (!existing) return true;
	return existing.sourceMtimeMs !== stat.mtimeMs || existing.sourceSize !== stat.size;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Incremental embedding job runner.
 *
 * One runner per `(type, modelKey)` is enforced with an in-process lock plus a
 * persisted `status: 'running'` guard. Progress (cursor/processed/failed) is
 * flushed to the job doc after every batch. Per-image read/stat failures
 * increment `failed` and continue; a batch embed or storage failure is a
 * job-level failure.
 */
export class EmbeddingJobRunner {
	private readonly deps: EmbeddingJobRunnerDeps;
	private readonly batchSize: number;
	private readonly active = new Map<string, string>();

	constructor(deps: EmbeddingJobRunnerDeps) {
		this.deps = deps;
		this.batchSize = deps.batchSize ?? resolveEmbeddingBatchSize();
	}

	private keyFor(modelKey: string): string {
		return `embedding:${modelKey}`;
	}

	getStatus(): EmbeddingRunnerStatus {
		return {
			isActive: this.active.size > 0,
			activeJobs: [...this.active.entries()].map(([key, jobId]) => ({
				modelKey: key.slice('embedding:'.length),
				jobId
			})),
			batchSize: this.batchSize
		};
	}

	isActive(): boolean {
		return this.active.size > 0;
	}

	async start(input: StartEmbeddingJobInput): Promise<StartedEmbeddingJob> {
		if (input.mode !== 'incremental' && input.mode !== 'full') {
			throw new EmbeddingJobValidationError(
				`mode must be "incremental" or "full", received ${String(input.mode)}`
			);
		}
		if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit <= 0)) {
			throw new EmbeddingJobValidationError('limit must be a positive integer');
		}

		const modelKey = input.modelKey ?? DEFAULT_MODEL_KEY;
		// Validate the key up front so a bad request fails before a job is created.
		try {
			getEmbeddingModelDescriptor(modelKey);
		} catch (error) {
			throw new EmbeddingJobValidationError(errorMessage(error));
		}

		const key = this.keyFor(modelKey);
		if (this.active.has(key)) {
			throw new EmbeddingJobConflictError(modelKey);
		}
		const running = await this.deps.jobs.listJobs({
			type: 'embedding',
			modelKey,
			status: 'running',
			limit: 1
		});
		if (running.length > 0) {
			throw new EmbeddingJobConflictError(modelKey);
		}

		const params: Record<string, unknown> = { mode: input.mode };
		if (input.limit !== undefined) params.limit = input.limit;
		let job: JobDoc;
		try {
			job = await this.deps.jobs.createJob({ type: 'embedding', modelKey, params });
		} catch (error) {
			// Two starters can both clear the preflight above; the unique
			// pending/running lease makes the loser's insert fail here.
			if (isDuplicateKeyError(error)) {
				throw new EmbeddingJobConflictError(modelKey);
			}
			throw error;
		}

		return this.launch(job);
	}

	private launch(job: JobDoc): StartedEmbeddingJob {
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

	/**
	 * Execute (or resume) a job. Reads `mode`/`limit` from `job.params` so a
	 * re-claimed job continues with the same semantics.
	 */
	async runJob(job: JobDoc): Promise<JobDoc> {
		const jobId = job._id.toString();
		const mode: EmbeddingJobMode = job.params?.mode === 'full' ? 'full' : 'incremental';
		const limit = typeof job.params?.limit === 'number' ? job.params.limit : null;

		// Claim the job. A null result means it is missing or already terminal
		// (e.g. cancelled before we started) - do not resurrect it.
		const claimed = await this.deps.jobs.claimJob(jobId);
		if (!claimed) {
			return (await this.deps.jobs.getJob(jobId)) ?? job;
		}

		let model: EmbeddingModelInterface;
		try {
			model = this.deps.getModel(job.modelKey);
		} catch (error) {
			return this.failJob(claimed, error);
		}

		const startedAt = claimed.startedAt ?? new Date().toISOString();
		const current = await this.deps.jobs.updateJob(jobId, { status: 'running', startedAt });
		const base = current ?? claimed;

		try {
			const totalImages = await this.deps.images.countImages();
			const total = limit != null ? Math.min(totalImages, limit) : totalImages;

			let cursor = base.cursor;
			let cursorId = base.cursorId ?? null;
			let processed = base.processed;
			let failed = base.failed;
			let embedded = Number((base.stats as Partial<EmbeddingJobStats> | undefined)?.embedded ?? 0);
			let skipped = Number((base.stats as Partial<EmbeddingJobStats> | undefined)?.skipped ?? 0);

			await this.deps.jobs.updateJob(jobId, { total });

			while (limit == null || processed < limit) {
				const state = await this.deps.jobs.getJob(jobId);
				if (!state) break;
				if (state.status === 'cancelled') {
					return this.finish(base, 'cancelled', {
						cursor,
						cursorId,
						processed,
						failed,
						total,
						embedded,
						skipped
					});
				}

				const remaining =
					limit == null ? this.batchSize : Math.min(this.batchSize, limit - processed);
				if (remaining <= 0) break;

				const batch = await this.deps.images.listImages(cursorId, remaining);
				if (batch.length === 0) break;

				const outcome = await this.processBatch(model, base.modelKey, batch, mode);
				failed += outcome.failed;
				embedded += outcome.embedded;
				skipped += outcome.skipped;
				cursor += batch.length;
				processed += batch.length;
				cursorId = batch[batch.length - 1]._id;

				await this.deps.jobs.updateJob(jobId, {
					cursor,
					cursorId,
					processed,
					failed,
					total,
					stats: { embedded, skipped }
				});
			}

			// Re-read before completing: a cancel that landed during the final
			// batch (whose iteration exits without another state check, e.g. at
			// `limit`) must finish as cancelled. `finishJob` is the hard guard.
			const finalState = await this.deps.jobs.getJob(jobId);
			if (finalState?.status === 'cancelled') {
				return this.finish(base, 'cancelled', {
					cursor,
					cursorId,
					processed,
					failed,
					total,
					embedded,
					skipped
				});
			}

			return this.finish(base, 'completed', {
				cursor,
				cursorId,
				processed,
				failed,
				total,
				embedded,
				skipped
			});
		} catch (error) {
			return this.failJob(base, error);
		}
	}

	private async processBatch(
		model: EmbeddingModelInterface,
		modelKey: string,
		batch: EmbeddingImageRef[],
		mode: EmbeddingJobMode
	): Promise<{ embedded: number; skipped: number; failed: number }> {
		let failed = 0;
		const dirty: { ref: EmbeddingImageRef; stat: EmbeddingFileStat }[] = [];

		for (const ref of batch) {
			try {
				const stat = await this.deps.files.stat(ref.imagePath);
				const existing =
					mode === 'full' ? null : await this.deps.embeddings.getByImageId(ref._id, modelKey);
				if (mode === 'full' || isEmbeddingDirty(existing, stat)) {
					dirty.push({ ref, stat });
				}
			} catch (error) {
				failed += 1;
				console.error(`Embedding stat failed for image ${ref._id}:`, errorMessage(error));
			}
		}

		const skipped = batch.length - dirty.length - failed;

		// Read bytes per image so a single unreadable file only fails that image.
		const ready: { ref: EmbeddingImageRef; stat: EmbeddingFileStat; data: Buffer }[] = [];
		for (const item of dirty) {
			try {
				const data = await this.deps.files.read(item.ref.imagePath);
				ready.push({ ...item, data });
			} catch (error) {
				failed += 1;
				console.error(`Embedding read failed for image ${item.ref._id}:`, errorMessage(error));
			}
		}

		if (ready.length === 0) {
			return { embedded: 0, skipped, failed };
		}

		// A failure here (service down, dim mismatch, NaN) is job-level and
		// bubbles up to failJob.
		const vectors = await model.embedImages(
			ready.map((item) => ({ id: item.ref._id, data: item.data }))
		);
		if (vectors.length !== ready.length) {
			throw new Error(
				`Embedding model returned ${vectors.length} vectors for ${ready.length} images`
			);
		}

		const updatedAt = new Date().toISOString();
		await this.deps.embeddings.upsertMany(
			ready.map((item, index) => ({
				imageId: item.ref._id,
				modelKey,
				dim: vectors[index].length,
				vector: new Binary(encodeFp16(vectors[index])),
				sourceMtimeMs: item.stat.mtimeMs,
				sourceSize: item.stat.size,
				updatedAt
			}))
		);

		return { embedded: ready.length, skipped, failed };
	}

	private async finish(
		job: JobDoc,
		status: 'completed' | 'cancelled',
		progress: {
			cursor: number;
			cursorId: string | null;
			processed: number;
			failed: number;
			total: number;
			embedded: number;
			skipped: number;
		}
	): Promise<JobDoc> {
		const update: Partial<JobDoc> = {
			status,
			cursor: progress.cursor,
			processed: progress.processed,
			failed: progress.failed,
			total: progress.total,
			stats: { embedded: progress.embedded, skipped: progress.skipped },
			completedAt: new Date().toISOString()
		};
		if (progress.cursorId) {
			update.cursorId = progress.cursorId;
		}
		const updated = await this.deps.jobs.finishJob(job._id.toString(), update);
		return updated ?? job;
	}

	private async failJob(job: JobDoc, error: unknown): Promise<JobDoc> {
		const message = errorMessage(error);
		console.error(`Embedding job ${job._id.toString()} failed: ${message}`);
		const updated = await this.deps.jobs.finishJob(job._id.toString(), {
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

	/**
	 * Re-claim `running` jobs left behind by a crash and continue them. Returns
	 * the number of jobs launched. Errors are contained per job (the runner
	 * marks the job failed) so this is safe to call at startup.
	 */
	async resumeInterruptedJobs(): Promise<number> {
		const resumable = await this.deps.jobs.findResumable();
		let resumed = 0;
		for (const job of resumable) {
			if (job.type !== 'embedding') continue;
			const key = this.keyFor(job.modelKey);
			if (this.active.has(key)) continue;
			this.launch(job);
			resumed += 1;
		}
		return resumed;
	}
}

const defaultImageSource: EmbeddingImageSource = {
	async listImages(afterId, limit) {
		const query: Record<string, unknown> = { type: 'image' };
		if (afterId) {
			query._id = { $gt: new ObjectId(afterId) };
		}
		const documents = await imageCollection
			.find(query, { projection: { _id: 1, imagePath: 1 } })
			.sort({ _id: 1 })
			.limit(limit)
			.toArray();
		return documents.map((document) => ({
			_id: String(document._id),
			imagePath: String(document.imagePath ?? '')
		}));
	},
	async countImages() {
		return imageCollection.countDocuments({ type: 'image' });
	}
};

const defaultFileReader: EmbeddingFileReader = {
	read: (path) => FileModel.read(path),
	async stat(path) {
		const stats = await statFile(path);
		return { mtimeMs: stats.mtimeMs, size: stats.size };
	}
};

export const embeddingJobRunner = new EmbeddingJobRunner({
	jobs: JobModel,
	embeddings: EmbeddingModel,
	images: defaultImageSource,
	files: defaultFileReader,
	getModel: getEmbeddingModel
});

export function startEmbeddingJob(input: StartEmbeddingJobInput): Promise<StartedEmbeddingJob> {
	return embeddingJobRunner.start(input);
}

export function cancelEmbeddingJob(jobId: string): Promise<JobDoc | null> {
	return embeddingJobRunner.cancel(jobId);
}

export function getEmbeddingJob(jobId: string): Promise<JobDoc | null> {
	return JobModel.getJob(jobId);
}

export function listEmbeddingJobs(filter?: JobListFilter): Promise<JobDoc[]> {
	return JobModel.listJobs(filter);
}

export function getEmbeddingRunnerStatus(): EmbeddingRunnerStatus {
	return embeddingJobRunner.getStatus();
}

export function resumeInterruptedJobs(): Promise<number> {
	return embeddingJobRunner.resumeInterruptedJobs();
}

// HMR-safe: hooks.server.ts reloads on edit, but the resume bootstrap must run
// once per process. The flag lives on globalThis so it survives module reloads.
const bootstrapState = globalThis as typeof globalThis & {
	__bibEmbeddingResumeStarted?: boolean;
};

/**
 * Wire-in point for hooks.server.ts. Non-blocking: a failed resume marks the
 * affected job failed (via the runner) rather than hanging startup.
 */
export function bootstrapEmbeddingJobs(): void {
	if (bootstrapState.__bibEmbeddingResumeStarted) return;
	bootstrapState.__bibEmbeddingResumeStarted = true;
	void resumeInterruptedJobs().catch((error) => {
		console.error('Failed to resume embedding jobs:', errorMessage(error));
	});
}
