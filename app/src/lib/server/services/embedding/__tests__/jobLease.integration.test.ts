import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoClient, type Collection } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createJobModel, type JobDoc } from '$lib/server/models/jobModel';
import {
	EmbeddingJobRunner,
	EmbeddingJobConflictError,
	type StartedEmbeddingJob
} from '../embeddingJob';
import {
	createFakeEmbeddingModel,
	createFakeFileReader,
	createFakeImageSource,
	createMemoryEmbeddingStore,
	type FakeFile
} from './embeddingJobFakes';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';

const files = new Map<string, FakeFile>([
	['/images/1.jpg', { mtimeMs: 1, size: 1, data: Buffer.from([1]) }]
]);

/**
 * Exercises the DB-backed job lease: the unique partial index on
 * `{ type, modelKey }` for pending/running jobs. Two separate runner instances
 * stand in for two processes so the in-process lock cannot mask the race.
 */
describe('job lease (integration)', () => {
	let mongod: MongoMemoryServer;
	let client: MongoClient;
	let jobsCollection: Collection<JobDoc>;

	beforeAll(async () => {
		mongod = await MongoMemoryServer.create();
		client = new MongoClient(mongod.getUri());
		await client.connect();
		jobsCollection = client.db('bib-jobs-lease').collection<JobDoc>('jobs');
	}, 120000);

	afterAll(async () => {
		await client?.close();
		await mongod?.stop();
	});

	beforeEach(async () => {
		await jobsCollection.deleteMany({});
		await jobsCollection.createIndex(
			{ type: 1, modelKey: 1 },
			{
				unique: true,
				partialFilterExpression: { $or: [{ status: 'pending' }, { status: 'running' }] }
			}
		);
	});

	function makeRunner(getModel: () => ReturnType<typeof createFakeEmbeddingModel>) {
		return new EmbeddingJobRunner({
			jobs: createJobModel(jobsCollection),
			embeddings: createMemoryEmbeddingStore(),
			images: createFakeImageSource([{ _id: 'img-1', imagePath: '/images/1.jpg' }]),
			files: createFakeFileReader(files),
			getModel,
			batchSize: 1
		});
	}

	it('creates exactly one job when two runners start concurrently', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Hold the winner inside its first batch so the lease stays held while the
		// second start races for the same (type, modelKey).
		const gatedModel = () => createFakeEmbeddingModel(4, { gate: () => gate });
		const first = makeRunner(gatedModel);
		const second = makeRunner(gatedModel);

		const outcomes = await Promise.allSettled([
			first.start({ modelKey: MODEL_KEY, mode: 'incremental' }),
			second.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		]);

		const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
		const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(EmbeddingJobConflictError);
		expect(await jobsCollection.countDocuments({ type: 'embedding', modelKey: MODEL_KEY })).toBe(1);

		release();
		const winner = fulfilled[0] as PromiseFulfilledResult<StartedEmbeddingJob>;
		const job = await winner.value.completed;
		expect(job.status).toBe('completed');
	}, 60000);

	it('frees the lease once the job completes', async () => {
		const first = makeRunner(() => createFakeEmbeddingModel(4));
		const second = makeRunner(() => createFakeEmbeddingModel(4));

		const completed = await (
			await first.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(completed.status).toBe('completed');

		// The completed job left the partial index, so a fresh start is allowed.
		const restarted = await (
			await second.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(restarted.status).toBe('completed');
		expect(await jobsCollection.countDocuments({ type: 'embedding', modelKey: MODEL_KEY })).toBe(2);
	}, 60000);
});
