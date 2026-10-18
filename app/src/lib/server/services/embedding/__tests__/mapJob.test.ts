import { describe, expect, it } from 'vitest';
import { Binary } from 'mongodb';
import type { EmbeddingUpsert } from '$lib/server/models/embeddingModel';
import { encodeFp16 } from '../fp16';
import { MapJobRunner, MapJobConflictError, MapJobValidationError } from '../mapJob';
import { createMemoryJobStore, createMemoryEmbeddingStore } from './embeddingJobFakes';
import { createFakeMapClient, createMemoryMapStore } from './mapJobFakes';
import type { MapFitPoint, MapFitResponse } from '../types';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';

function embeddingDoc(imageId: string, values: number[]): EmbeddingUpsert {
	return {
		imageId,
		modelKey: MODEL_KEY,
		dim: values.length,
		vector: new Binary(encodeFp16(new Float32Array(values))),
		sourceMtimeMs: 0,
		sourceSize: 0,
		updatedAt: '2024-01-01T00:00:00.000Z'
	};
}

function point(
	imageId: string,
	clusterId: number,
	overrides: Partial<MapFitPoint> = {}
): MapFitPoint {
	return {
		image_id: imageId,
		x: 0.1,
		y: 0.2,
		cluster_id: clusterId,
		density: 0.3,
		is_noise: clusterId === -1,
		...overrides
	};
}

function refitResponse(points: MapFitPoint[]): MapFitResponse {
	const noiseCount = points.filter((entry) => entry.is_noise).length;
	return {
		model_key: MODEL_KEY,
		mode: 'refit',
		fitted_at: '2024-02-01T00:00:00.000Z',
		points,
		clusters: [
			{
				cluster_id: 0,
				label: 'lighthouse night',
				terms: ['lighthouse', 'night'],
				size: points.filter((entry) => entry.cluster_id === 0).length,
				centroid: [0.1, 0.2],
				cover_image_ids: ['img-1']
			},
			{
				cluster_id: -1,
				label: 'Noise',
				terms: [],
				size: noiseCount,
				centroid: [0.5, 0.5],
				cover_image_ids: []
			}
		],
		meta: {
			point_count: points.length,
			cluster_count: 1,
			noise_count: noiseCount,
			params: { cluster_dim: 2, min_cluster_size: 3 }
		}
	};
}

function placeResponse(points: MapFitPoint[]): MapFitResponse {
	return {
		model_key: MODEL_KEY,
		mode: 'place',
		fitted_at: '2024-02-01T00:00:00.000Z',
		points,
		clusters: [
			{
				cluster_id: 0,
				label: 'lighthouse night',
				terms: ['lighthouse', 'night'],
				size: 0,
				centroid: [0.1, 0.2],
				cover_image_ids: ['img-1']
			},
			{
				cluster_id: -1,
				label: 'Noise',
				terms: [],
				size: 0,
				centroid: [0.5, 0.5],
				cover_image_ids: []
			}
		],
		meta: { point_count: 0, cluster_count: 1, noise_count: 0, params: {} }
	};
}

function buildRunner(mapClient: ReturnType<typeof createFakeMapClient>) {
	const jobs = createMemoryJobStore();
	const embeddings = createMemoryEmbeddingStore();
	const maps = createMemoryMapStore();
	const runner = new MapJobRunner({ jobs, embeddings, maps, mapClient });
	return { runner, jobs, embeddings, maps };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('waitFor timed out');
}

describe('MapJobRunner refit', () => {
	it('replaces points, clusters and meta for the model', async () => {
		const mapClient = createFakeMapClient(() =>
			refitResponse([point('img-1', 0), point('img-2', 0), point('img-3', -1)])
		);
		const { runner, embeddings, maps } = buildRunner(mapClient);
		await embeddings.upsertMany([
			embeddingDoc('img-1', [1, 0, 0, 0]),
			embeddingDoc('img-2', [0.9, 0.1, 0, 0]),
			embeddingDoc('img-3', [0, 0, 0, 1])
		]);

		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'refit' })).completed;

		expect(job.status).toBe('completed');
		expect(job.total).toBe(3);
		expect(job.processed).toBe(3);
		expect(job.stats).toMatchObject({ points: 3, clusters: 2, noise: 1 });

		const storedPoints = maps.points.get(MODEL_KEY)!;
		expect(storedPoints).toHaveLength(3);
		expect(storedPoints.find((entry) => entry.imageId === 'img-3')).toMatchObject({
			clusterId: -1,
			isNoise: true
		});

		const meta = await maps.getMeta(MODEL_KEY);
		expect(meta).toMatchObject({
			modelKey: MODEL_KEY,
			dim: 768,
			fittedAt: '2024-02-01T00:00:00.000Z',
			pointCount: 3,
			clusterCount: 1,
			noiseCount: 1
		});

		const clusterIds = (await maps.getClusters(MODEL_KEY)).map((cluster) => cluster.clusterId);
		expect(clusterIds).toEqual([-1, 0]);
		expect(mapClient.calls[0]).toMatchObject({ modelKey: MODEL_KEY, mode: 'refit' });
	});

	it('replaces stale points from a previous refit', async () => {
		const mapClient = createFakeMapClient(() => refitResponse([point('img-1', 0)]));
		const { runner, embeddings, maps } = buildRunner(mapClient);
		await embeddings.upsertMany([embeddingDoc('img-1', [1, 0, 0, 0])]);

		// Pre-existing rows for a previous fit.
		await maps.upsertPoints([
			{
				modelKey: MODEL_KEY,
				imageId: 'stale',
				x: 0,
				y: 0,
				clusterId: 9,
				density: 0,
				isNoise: false,
				updatedAt: '2024-01-01T00:00:00.000Z'
			}
		]);

		await (
			await runner.start({ modelKey: MODEL_KEY, mode: 'refit' })
		).completed;
		const storedPoints = maps.points.get(MODEL_KEY)!;
		expect(storedPoints.map((entry) => entry.imageId)).toEqual(['img-1']);
	});
});

describe('MapJobRunner place', () => {
	function seedFitted(maps: ReturnType<typeof createMemoryMapStore>) {
		return maps.replaceForModel(MODEL_KEY, {
			meta: {
				modelKey: MODEL_KEY,
				dim: 4,
				fittedAt: '2024-02-01T00:00:00.000Z',
				params: {},
				pointCount: 2,
				clusterCount: 1,
				noiseCount: 0
			},
			points: [
				{
					modelKey: MODEL_KEY,
					imageId: 'img-1',
					x: 0,
					y: 0,
					clusterId: 0,
					density: 0.1,
					isNoise: false,
					updatedAt: '2024-02-01T00:00:00.000Z'
				},
				{
					modelKey: MODEL_KEY,
					imageId: 'img-2',
					x: 0.1,
					y: 0.1,
					clusterId: 0,
					density: 0.1,
					isNoise: false,
					updatedAt: '2024-02-01T00:00:00.000Z'
				}
			],
			clusters: [
				{
					modelKey: MODEL_KEY,
					clusterId: 0,
					label: 'lighthouse',
					terms: ['lighthouse'],
					size: 2,
					centroid: [0.1, 0.2],
					coverImageIds: ['img-1'],
					updatedAt: '2024-02-01T00:00:00.000Z'
				},
				{
					modelKey: MODEL_KEY,
					clusterId: -1,
					label: 'Noise',
					terms: [],
					size: 0,
					centroid: [0.5, 0.5],
					coverImageIds: [],
					updatedAt: '2024-02-01T00:00:00.000Z'
				}
			]
		});
	}

	it('sends only unmapped vectors and folds the deltas into clusters and meta', async () => {
		const mapClient = createFakeMapClient(() =>
			placeResponse([point('img-3', 0), point('img-4', -1)])
		);
		const { runner, embeddings, maps } = buildRunner(mapClient);
		await seedFitted(maps);
		await embeddings.upsertMany([
			embeddingDoc('img-1', [1, 0, 0, 0]),
			embeddingDoc('img-2', [0.9, 0.1, 0, 0]),
			embeddingDoc('img-3', [0.95, 0.05, 0, 0]),
			embeddingDoc('img-4', [0, 0, 0, 1])
		]);

		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'place' })).completed;

		expect(job.status).toBe('completed');
		expect(job.stats).toMatchObject({ points: 2, noise: 1 });

		const storedPoints = maps.points.get(MODEL_KEY)!;
		expect(storedPoints.map((entry) => entry.imageId).sort()).toEqual([
			'img-1',
			'img-2',
			'img-3',
			'img-4'
		]);
		expect(storedPoints.find((entry) => entry.imageId === 'img-4')!.isNoise).toBe(true);

		const clusters = await maps.getClusters(MODEL_KEY);
		expect(clusters.find((cluster) => cluster.clusterId === 0)!.size).toBe(3);
		expect(clusters.find((cluster) => cluster.clusterId === -1)!.size).toBe(1);

		const meta = await maps.getMeta(MODEL_KEY);
		expect(meta).toMatchObject({ pointCount: 4, clusterCount: 1, noiseCount: 1 });

		const call = mapClient.calls[0];
		expect(call.mode).toBe('place');
		expect(call.newImages?.map((image) => image.id).sort()).toEqual(['img-3', 'img-4']);
		expect(call.newImages?.find((image) => image.id === 'img-3')!.vectorFp16B64).toBe(
			encodeFp16(new Float32Array([0.95, 0.05, 0, 0])).toString('base64')
		);
	});

	it('recomputes meta.pointCount from stored points instead of accumulating deltas', async () => {
		const mapClient = createFakeMapClient(() => placeResponse([point('img-3', 0)]));
		const { runner, embeddings, maps } = buildRunner(mapClient);
		await seedFitted(maps);
		await embeddings.upsertMany([
			embeddingDoc('img-1', [1, 0, 0, 0]),
			embeddingDoc('img-2', [0.9, 0.1, 0, 0]),
			embeddingDoc('img-3', [0.95, 0.05, 0, 0])
		]);

		// Out-of-band deletion: the row is gone but the stored meta still counts it.
		maps.points.get(MODEL_KEY)!.shift();

		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'place' })).completed;
		expect(job.status).toBe('completed');

		const stored = maps.points.get(MODEL_KEY)!;
		const meta = await maps.getMeta(MODEL_KEY);
		expect(meta!.pointCount).toBe(stored.length);
		expect(meta!.pointCount).toBe(2);
	});

	it('is a no-op when every embedding already has a point', async () => {
		const mapClient = createFakeMapClient(() => placeResponse([]));
		const { runner, embeddings, maps } = buildRunner(mapClient);
		await seedFitted(maps);
		await embeddings.upsertMany([
			embeddingDoc('img-1', [1, 0, 0, 0]),
			embeddingDoc('img-2', [0.9, 0.1, 0, 0])
		]);

		const job = await (await runner.start({ modelKey: MODEL_KEY, mode: 'place' })).completed;

		expect(job.status).toBe('completed');
		expect(job.stats).toMatchObject({ points: 0 });
		expect(mapClient.calls).toHaveLength(0);
		expect((await maps.getMeta(MODEL_KEY))!.pointCount).toBe(2);
	});
});

describe('MapJobRunner guards', () => {
	it('rejects an invalid mode', async () => {
		const mapClient = createFakeMapClient(() => refitResponse([]));
		const { runner } = buildRunner(mapClient);
		await expect(
			runner.start({ modelKey: MODEL_KEY, mode: 'nope' as 'refit' })
		).rejects.toBeInstanceOf(MapJobValidationError);
	});

	it('rejects non-positive fit params', async () => {
		const mapClient = createFakeMapClient(() => refitResponse([]));
		const { runner } = buildRunner(mapClient);
		await expect(
			runner.start({ modelKey: MODEL_KEY, mode: 'refit', params: { n_neighbors: 0 } })
		).rejects.toBeInstanceOf(MapJobValidationError);
	});

	it('refuses place before a refit', async () => {
		const mapClient = createFakeMapClient(() => placeResponse([]));
		const { runner } = buildRunner(mapClient);
		await expect(runner.start({ modelKey: MODEL_KEY, mode: 'place' })).rejects.toBeInstanceOf(
			MapJobConflictError
		);
	});

	it('refuses a second concurrent job for the same model', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const mapClient = createFakeMapClient(async () => {
			await gate;
			return refitResponse([point('img-1', 0)]);
		});
		const { runner, embeddings } = buildRunner(mapClient);
		await embeddings.upsertMany([embeddingDoc('img-1', [1, 0, 0, 0])]);

		const first = await runner.start({ modelKey: MODEL_KEY, mode: 'refit' });
		await waitFor(() => mapClient.calls.length >= 1);

		await expect(runner.start({ modelKey: MODEL_KEY, mode: 'refit' })).rejects.toBeInstanceOf(
			MapJobConflictError
		);

		release();
		await first.completed;
	});

	it('converts a duplicate-key lease failure into a conflict', async () => {
		const mapClient = createFakeMapClient(() => refitResponse([]));
		const { runner, jobs } = buildRunner(mapClient);
		jobs.createJob = async () => {
			const error: Error & { code?: number } = new Error('E11000 duplicate key error');
			error.code = 11000;
			throw error;
		};

		await expect(runner.start({ modelKey: MODEL_KEY, mode: 'refit' })).rejects.toBeInstanceOf(
			MapJobConflictError
		);
	});
});

describe('MapJobRunner resume', () => {
	it('re-claims a running map job left behind by a crash', async () => {
		const mapClient = createFakeMapClient(() => refitResponse([point('img-1', 0)]));
		const { runner, jobs, embeddings, maps } = buildRunner(mapClient);
		await embeddings.upsertMany([embeddingDoc('img-1', [1, 0, 0, 0])]);

		const created = await jobs.createJob({
			type: 'map',
			modelKey: MODEL_KEY,
			params: { mode: 'refit' }
		});
		await jobs.updateJob(created._id.toString(), { status: 'running' });

		expect(await runner.resumeInterruptedJobs()).toBe(1);

		const startedAt = Date.now();
		let finished = await jobs.getJob(created._id.toString());
		while (Date.now() - startedAt < 2000) {
			finished = await jobs.getJob(created._id.toString());
			if (finished?.status === 'completed') break;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}

		expect(finished?.status).toBe('completed');
		expect((await maps.getMeta(MODEL_KEY))?.pointCount).toBe(1);
	});
});
