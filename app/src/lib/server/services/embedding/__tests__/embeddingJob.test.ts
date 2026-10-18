import { describe, expect, it } from 'vitest';
import {
	EmbeddingJobRunner,
	isEmbeddingDirty,
	EmbeddingJobConflictError,
	EmbeddingJobValidationError
} from '../embeddingJob';
import {
	createFakeEmbeddingModel,
	createFakeFileReader,
	createFakeImageSource,
	createMemoryEmbeddingStore,
	createMemoryJobStore,
	type FakeFile
} from './embeddingJobFakes';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';

function seedFiles(count: number, mtimeMs = 1000): Map<string, FakeFile> {
	const files = new Map<string, FakeFile>();
	for (let i = 0; i < count; i += 1) {
		files.set(`/images/${i}.jpg`, { mtimeMs, size: 10 + i, data: Buffer.from([i]) });
	}
	return files;
}

function seedRefs(count: number) {
	return Array.from({ length: count }, (_unused, i) => ({
		_id: `image-${i}`,
		imagePath: `/images/${i}.jpg`
	}));
}

function buildRunner(options: {
	count: number;
	batchSize?: number;
	files?: Map<string, FakeFile>;
	failures?: { read?: Set<string>; stat?: Set<string> };
	model?: ReturnType<typeof createFakeEmbeddingModel>;
}) {
	const jobs = createMemoryJobStore();
	const embeddings = createMemoryEmbeddingStore();
	const files = options.files ?? seedFiles(options.count);
	const model = options.model ?? createFakeEmbeddingModel(4);
	const runner = new EmbeddingJobRunner({
		jobs,
		embeddings,
		images: createFakeImageSource(seedRefs(options.count)),
		files: createFakeFileReader(files, options.failures),
		getModel: () => model,
		batchSize: options.batchSize
	});
	return { runner, jobs, embeddings, files, model };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('waitFor timed out');
}

describe('isEmbeddingDirty', () => {
	it('is dirty when no stored row exists', () => {
		expect(isEmbeddingDirty(null, { mtimeMs: 1000, size: 10 })).toBe(true);
	});

	it('is clean when mtime and size match', () => {
		expect(
			isEmbeddingDirty({ sourceMtimeMs: 1000, sourceSize: 10 }, { mtimeMs: 1000, size: 10 })
		).toBe(false);
	});

	it('is dirty when the mtime changes', () => {
		expect(
			isEmbeddingDirty({ sourceMtimeMs: 1000, sourceSize: 10 }, { mtimeMs: 2000, size: 10 })
		).toBe(true);
	});

	it('is dirty when the size changes', () => {
		expect(
			isEmbeddingDirty({ sourceMtimeMs: 1000, sourceSize: 10 }, { mtimeMs: 1000, size: 11 })
		).toBe(true);
	});
});

describe('EmbeddingJobRunner batching and cursor', () => {
	it('embeds all images across batches and advances the cursor', async () => {
		const { runner, model, embeddings } = buildRunner({ count: 5, batchSize: 2 });
		const { completed } = await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' });
		const job = await completed;

		expect(job.status).toBe('completed');
		expect(job.total).toBe(5);
		expect(job.cursor).toBe(5);
		expect(job.processed).toBe(5);
		expect(job.failed).toBe(0);
		expect(job.stats).toMatchObject({ embedded: 5, skipped: 0 });
		expect(model.calls.map((call) => call.length)).toEqual([2, 2, 1]);
		expect(embeddings.docs.size).toBe(5);
	});

	it('is idempotent: a second incremental run skips every clean image', async () => {
		const { runner, model } = buildRunner({ count: 4, batchSize: 2 });
		await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		model.calls.length = 0;

		const second = await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(second.status).toBe('completed');
		expect(second.stats).toMatchObject({ embedded: 0, skipped: 4 });
		expect(model.calls).toEqual([]);
	});

	it('re-embeds exactly the images whose mtime changed', async () => {
		const files = seedFiles(4);
		const { runner, model } = buildRunner({ count: 4, batchSize: 4, files });
		await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		model.calls.length = 0;

		const touched = files.get('/images/2.jpg')!;
		touched.mtimeMs += 1;

		const second = await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(second.stats).toMatchObject({ embedded: 1, skipped: 3 });
		expect(model.calls).toEqual([['image-2']]);
	});

	it("mode 'full' re-embeds every image even when clean", async () => {
		const { runner, model } = buildRunner({ count: 3, batchSize: 3 });
		await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		model.calls.length = 0;

		const full = await (await runner.start({ modelKey: MODEL_KEY, mode: 'full' })).completed;
		expect(full.stats).toMatchObject({ embedded: 3, skipped: 0 });
		expect(model.calls.map((call) => call.length)).toEqual([3]);
	});
});

describe('EmbeddingJobRunner failure handling', () => {
	it('increments failed and continues when a single file cannot be read', async () => {
		const { runner, model, embeddings } = buildRunner({
			count: 4,
			batchSize: 4,
			failures: { read: new Set(['/images/1.jpg']) }
		});
		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })).completed;

		expect(job.status).toBe('completed');
		expect(job.failed).toBe(1);
		expect(job.stats).toMatchObject({ embedded: 3, skipped: 0 });
		expect(embeddings.docs.size).toBe(3);
		expect(model.calls[0]).not.toContain('image-1');
	});

	it('fails the whole job when the embedding service errors', async () => {
		const { runner } = buildRunner({
			count: 3,
			model: createFakeEmbeddingModel(4, { fail: true })
		});
		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })).completed;

		expect(job.status).toBe('failed');
		expect(job.error).toContain('embedding service unavailable');
	});
});

describe('EmbeddingJobRunner cancellation', () => {
	it('stops at the batch boundary after a cooperative cancel', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const model = createFakeEmbeddingModel(4, { gate: () => gate });
		const { runner } = buildRunner({ count: 3, batchSize: 1, model });

		const { jobId, completed } = await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' });
		await waitFor(() => model.calls.length >= 1);

		const cancelled = await runner.cancel(jobId);
		expect(cancelled?.status).toBe('cancelled');

		release();
		const job = await completed;

		expect(job.status).toBe('cancelled');
		expect(job.processed).toBeLessThan(job.total);
		expect(model.calls.length).toBeLessThan(3);
	});

	it('keeps a cancel that lands during the final limited batch', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const model = createFakeEmbeddingModel(4, { gate: () => gate });
		// `limit` equals the batch size, so the loop exits right after this batch
		// without another status check before `finish`.
		const { runner } = buildRunner({ count: 3, batchSize: 3, model });

		const { jobId, completed } = await runner.start({
			modelKey: MODEL_KEY,
			mode: 'incremental',
			limit: 3
		});
		await waitFor(() => model.calls.length >= 1);

		const cancelled = await runner.cancel(jobId);
		expect(cancelled?.status).toBe('cancelled');

		release();
		const job = await completed;

		expect(job.status).toBe('cancelled');
		expect(job.completedAt).toBeDefined();
	});

	it('refuses to cancel an already completed job', async () => {
		const { runner } = buildRunner({ count: 2, batchSize: 2 });
		const { jobId, completed } = await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' });
		await completed;

		const again = await runner.cancel(jobId);
		expect(again?.status).toBe('completed');
	});
});

describe('EmbeddingJobRunner guards', () => {
	it('rejects an invalid mode', async () => {
		const { runner } = buildRunner({ count: 1 });
		await expect(
			runner.start({ modelKey: MODEL_KEY, mode: 'nope' as 'incremental' })
		).rejects.toBeInstanceOf(EmbeddingJobValidationError);
	});

	it('rejects a second concurrent job for the same model', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const model = createFakeEmbeddingModel(4, { gate: () => gate });
		const { runner } = buildRunner({ count: 3, batchSize: 1, model });

		const first = await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' });
		await waitFor(() => model.calls.length >= 1);

		await expect(runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })).rejects.toBeInstanceOf(
			EmbeddingJobConflictError
		);

		await runner.cancel(first.jobId);
		release();
		await first.completed;
	});

	it('converts a duplicate-key lease failure into a conflict', async () => {
		const { runner, jobs } = buildRunner({ count: 1 });
		jobs.createJob = async () => {
			const error: Error & { code?: number } = new Error('E11000 duplicate key error');
			error.code = 11000;
			throw error;
		};

		await expect(runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })).rejects.toBeInstanceOf(
			EmbeddingJobConflictError
		);
	});
});

describe('EmbeddingJobRunner resume', () => {
	it('re-claims a running job left behind by a crash and continues', async () => {
		const jobs = createMemoryJobStore();
		const embeddings = createMemoryEmbeddingStore();
		const files = seedFiles(4);
		const model = createFakeEmbeddingModel(4);
		const runner = new EmbeddingJobRunner({
			jobs,
			embeddings,
			images: createFakeImageSource(seedRefs(4)),
			files: createFakeFileReader(files),
			getModel: () => model,
			batchSize: 2
		});

		// Simulate a crash: a running job with the first batch already done.
		const created = await jobs.createJob({ type: 'embedding', modelKey: MODEL_KEY });
		await jobs.updateJob(created._id.toString(), {
			status: 'running',
			cursor: 2,
			cursorId: 'image-1',
			processed: 2,
			total: 4
		});

		expect(await runner.resumeInterruptedJobs()).toBe(1);
		await waitFor(() => model.calls.length >= 1);

		const finished = await waitForJob(jobs, created._id.toString());
		expect(finished?.status).toBe('completed');
		expect(finished?.cursor).toBe(4);
		expect(model.calls).toEqual([['image-2', 'image-3']]);
	});

	it('does not skip images when earlier images are removed mid-run', async () => {
		const jobs = createMemoryJobStore();
		const embeddings = createMemoryEmbeddingStore();
		const files = seedFiles(4);
		const model = createFakeEmbeddingModel(4);
		const refs = seedRefs(4);
		const runner = new EmbeddingJobRunner({
			jobs,
			embeddings,
			images: createFakeImageSource(refs),
			files: createFakeFileReader(files),
			getModel: () => model,
			batchSize: 2
		});

		// Crash after the first batch, then delete an image that is already done.
		const created = await jobs.createJob({ type: 'embedding', modelKey: MODEL_KEY });
		await jobs.updateJob(created._id.toString(), {
			status: 'running',
			cursor: 2,
			cursorId: 'image-1',
			processed: 2,
			total: 4
		});
		refs.shift();

		expect(await runner.resumeInterruptedJobs()).toBe(1);
		const finished = await waitForJob(jobs, created._id.toString());
		expect(finished?.status).toBe('completed');
		// Offset pagination would have skipped image-2 here; the _id cursor does not.
		expect(model.calls).toEqual([['image-2', 'image-3']]);
	});
});

async function waitForJob(
	jobs: ReturnType<typeof createMemoryJobStore>,
	jobId: string
): Promise<import('$lib/server/models/jobModel').JobDoc | null> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < 2000) {
		const job = await jobs.getJob(jobId);
		if (
			job &&
			(job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled')
		) {
			return job;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return null;
}
