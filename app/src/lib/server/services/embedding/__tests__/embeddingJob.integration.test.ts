import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createEmbeddingModel, type EmbeddingDoc } from '$lib/server/models/embeddingModel';
import { createJobModel, type JobDoc } from '$lib/server/models/jobModel';
import { EmbeddingJobRunner, type EmbeddingImageSource } from '../embeddingJob';
import { decodeFp16 } from '../fp16';
import { createFakeEmbeddingModel, createFakeFileReader, type FakeFile } from './embeddingJobFakes';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';
const DIM = 8;
const IMAGE_COUNT = 5;

describe('embedding job integration (M1 incremental proof)', () => {
	let mongod: MongoMemoryServer;
	let client: MongoClient;
	let db: Db;
	let images: Collection;

	beforeAll(async () => {
		mongod = await MongoMemoryServer.create();
		client = new MongoClient(mongod.getUri());
		await client.connect();
		db = client.db('bib-embedding-test');
		images = db.collection('testimages');

		await db
			.collection<EmbeddingDoc>('embeddings')
			.createIndex({ imageId: 1, modelKey: 1 }, { unique: true });
		await db.collection<EmbeddingDoc>('embeddings').createIndex({ modelKey: 1 });
	}, 120000);

	afterAll(async () => {
		await client?.close();
		await mongod?.stop();
	});

	function freshRunner() {
		const embeddingStore = createEmbeddingModel(db.collection<EmbeddingDoc>('embeddings'));
		const jobStore = createJobModel(db.collection<JobDoc>('jobs'));
		const model = createFakeEmbeddingModel(DIM);

		const imageSource: EmbeddingImageSource = {
			async listImages(afterId, limit) {
				const query: Record<string, unknown> = { type: 'image' };
				if (afterId) {
					query._id = { $gt: new ObjectId(afterId) };
				}
				const documents = await images.find(query).sort({ _id: 1 }).limit(limit).toArray();
				return documents.map((document) => ({
					_id: String(document._id),
					imagePath: String(document.imagePath)
				}));
			},
			async countImages() {
				return images.countDocuments({ type: 'image' });
			}
		};

		return {
			runner: new EmbeddingJobRunner({
				jobs: jobStore,
				embeddings: embeddingStore,
				images: imageSource,
				files: createFakeFileReader(files),
				getModel: () => model,
				batchSize: 2
			}),
			embeddingStore,
			model
		};
	}

	const files = new Map<string, FakeFile>();

	beforeAll(async () => {
		files.clear();
		for (let i = 0; i < IMAGE_COUNT; i += 1) {
			const path = `/images/${i}.jpg`;
			await images.insertOne({ _id: new ObjectId(), type: 'image', imagePath: path });
			files.set(path, { mtimeMs: 1000 + i, size: 10 + i, data: Buffer.from([i]) });
		}
	});

	it('first run embeds all images, second run embeds none', async () => {
		const { runner, embeddingStore } = freshRunner();

		const first = await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(first.status).toBe('completed');
		expect(first.total).toBe(IMAGE_COUNT);
		expect(first.cursor).toBe(IMAGE_COUNT);
		expect(first.processed).toBe(IMAGE_COUNT);
		expect(first.failed).toBe(0);
		expect(first.stats).toMatchObject({ embedded: IMAGE_COUNT, skipped: 0 });

		// Stored vectors decode to length dim and are finite.
		const stored = await embeddingStore.getAllForModel(MODEL_KEY);
		expect(stored).toHaveLength(IMAGE_COUNT);
		for (const doc of stored) {
			expect(doc.dim).toBe(DIM);
			expect(doc.vector.sub_type).toBe(0);
			const decoded = decodeFp16(Buffer.from(doc.vector.buffer));
			expect(decoded).toHaveLength(DIM);
			expect([...decoded].every((value) => Number.isFinite(value))).toBe(true);
		}

		const second = await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })
		).completed;
		expect(second.status).toBe('completed');
		expect(second.stats).toMatchObject({ embedded: 0, skipped: IMAGE_COUNT });
		expect(await embeddingStore.countForModel(MODEL_KEY)).toBe(IMAGE_COUNT);
	}, 60000);

	it('touching one file mtime re-embeds exactly that image', async () => {
		const { runner, model } = freshRunner();

		const touched = files.get('/images/3.jpg')!;
		touched.mtimeMs += 500;

		const run = await (await runner.start({ modelKey: MODEL_KEY, mode: 'incremental' })).completed;
		expect(run.status).toBe('completed');
		expect(run.stats).toMatchObject({ embedded: 1, skipped: IMAGE_COUNT - 1 });
		expect(model.calls).toHaveLength(1);
		expect(model.calls[0]).toHaveLength(1);
	}, 60000);

	it("mode 'full' re-embeds every image", async () => {
		const { runner, model } = freshRunner();

		const run = await (await runner.start({ modelKey: MODEL_KEY, mode: 'full' })).completed;
		expect(run.status).toBe('completed');
		expect(run.stats).toMatchObject({ embedded: IMAGE_COUNT, skipped: 0 });
		expect(model.calls.length).toBeGreaterThan(0);
	}, 60000);
});
