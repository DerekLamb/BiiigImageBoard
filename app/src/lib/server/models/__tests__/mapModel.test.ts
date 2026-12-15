import { describe, expect, it } from 'vitest';
import { createMapModel, type MapSnapshot } from '../mapModel';

type MapCollections = Parameters<typeof createMapModel>[0];

// Minimal stand-ins that record writes; `createMapModel` is the factory used by
// production, so the ordering under test is the one the app runs.
function fakeCollections(options: { failPointsInsert?: boolean } = {}) {
	const metas = new Map<string, Record<string, unknown>>();
	const points: Record<string, unknown>[] = [];
	const clusters: Record<string, unknown>[] = [];

	const meta = {
		async deleteOne(filter: { _id: string }) {
			metas.delete(filter._id);
			return { acknowledged: true, deletedCount: 1 };
		},
		async findOne(filter: { _id: string }) {
			return metas.get(filter._id) ?? null;
		},
		async updateOne(filter: { _id: string }, update: { $set: Record<string, unknown> }) {
			metas.set(filter._id, { _id: filter._id, ...update.$set });
			return { acknowledged: true };
		}
	};

	const pointsCollection = {
		async deleteMany() {
			points.length = 0;
			return { acknowledged: true, deletedCount: 0 };
		},
		async insertMany(documents: Record<string, unknown>[]) {
			if (options.failPointsInsert) {
				throw new Error('points insert failed');
			}
			points.push(...documents);
			return { acknowledged: true, insertedCount: documents.length };
		}
	};

	const clustersCollection = {
		async deleteMany() {
			clusters.length = 0;
			return { acknowledged: true, deletedCount: 0 };
		},
		async insertMany(documents: Record<string, unknown>[]) {
			clusters.push(...documents);
			return { acknowledged: true, insertedCount: documents.length };
		}
	};

	return {
		collections: {
			meta,
			points: pointsCollection,
			clusters: clustersCollection
		} as unknown as MapCollections,
		metas,
		points,
		clusters
	};
}

const snapshot: MapSnapshot = {
	meta: {
		modelKey: 'm',
		dim: 768,
		fittedAt: 'new',
		params: {},
		pointCount: 1,
		clusterCount: 1,
		noiseCount: 0
	},
	points: [
		{
			modelKey: 'm',
			imageId: 'img-1',
			x: 0,
			y: 0,
			clusterId: 0,
			density: 0.1,
			isNoise: false,
			updatedAt: 'new'
		}
	],
	clusters: [
		{
			modelKey: 'm',
			clusterId: 0,
			label: 'group',
			terms: [],
			size: 1,
			centroid: [0, 0],
			coverImageIds: [],
			updatedAt: 'new'
		}
	]
};

describe('createMapModel.replaceForModel', () => {
	it('writes points, clusters and meta on a clean refit', async () => {
		const { collections, metas, points, clusters } = fakeCollections();
		const model = createMapModel(collections);

		await model.replaceForModel('m', snapshot);

		expect(points).toHaveLength(1);
		expect(clusters).toHaveLength(1);
		expect(metas.get('m')).toMatchObject({ modelKey: 'm', pointCount: 1 });
		expect(await model.getMeta('m')).toMatchObject({ dim: 768, pointCount: 1 });
	});

	it('leaves meta absent when the point insert fails (readers see an empty map)', async () => {
		const { collections, metas, points } = fakeCollections({ failPointsInsert: true });
		const model = createMapModel(collections);

		// A previous fit exists before the broken refit starts.
		await model.upsertMeta({
			modelKey: 'm',
			dim: 768,
			fittedAt: 'old',
			params: {},
			pointCount: 1,
			clusterCount: 1,
			noiseCount: 0
		});

		await expect(model.replaceForModel('m', snapshot)).rejects.toThrow('points insert failed');

		expect(metas.has('m')).toBe(false);
		expect(await model.getMeta('m')).toBeNull();
		expect(points).toHaveLength(0);
	});
});

describe('createMapModel.removePointsForImage', () => {
	it('deletes the point and recomputes cluster sizes and meta counts', async () => {
		const points = [
			{ modelKey: 'm', imageId: 'a', clusterId: 0, x: 0, y: 0, density: 0, isNoise: false },
			{ modelKey: 'm', imageId: 'b', clusterId: 0, x: 1, y: 1, density: 0, isNoise: false },
			{ modelKey: 'm', imageId: 'c', clusterId: -1, x: 2, y: 2, density: 0, isNoise: true }
		];
		const clusters = [
			{
				modelKey: 'm',
				clusterId: 0,
				label: 'one',
				terms: [],
				size: 2,
				centroid: [],
				coverImageIds: []
			},
			{
				modelKey: 'm',
				clusterId: 1,
				label: 'empty',
				terms: [],
				size: 1,
				centroid: [],
				coverImageIds: []
			},
			{
				modelKey: 'm',
				clusterId: -1,
				label: 'Noise',
				terms: [],
				size: 1,
				centroid: [],
				coverImageIds: []
			}
		];
		const meta = {
			_id: 'm',
			modelKey: 'm',
			dim: 768,
			fittedAt: 'old',
			params: {},
			pointCount: 3,
			clusterCount: 2,
			noiseCount: 1,
			updatedAt: 'old'
		};

		const collections = {
			meta: {
				async findOne() {
					return meta;
				},
				async updateOne(_filter: unknown, update: { $set: Record<string, unknown> }) {
					Object.assign(meta, update.$set);
					return { acknowledged: true };
				}
			},
			points: {
				find(filter: { imageId?: string; modelKey?: string }) {
					return {
						async toArray() {
							return points.filter(
								(point) =>
									(!filter.imageId || point.imageId === filter.imageId) &&
									(!filter.modelKey || point.modelKey === filter.modelKey)
							);
						}
					};
				},
				async deleteMany(filter: { imageId?: string }) {
					for (let i = points.length - 1; i >= 0; i -= 1) {
						if (!filter.imageId || points[i].imageId === filter.imageId) points.splice(i, 1);
					}
					return { acknowledged: true };
				}
			},
			clusters: {
				find(filter: { modelKey?: string }) {
					return {
						async toArray() {
							return clusters.filter(
								(cluster) => !filter.modelKey || cluster.modelKey === filter.modelKey
							);
						}
					};
				},
				async deleteOne(filter: { modelKey?: string; clusterId?: number }) {
					const index = clusters.findIndex(
						(cluster) =>
							cluster.modelKey === filter.modelKey && cluster.clusterId === filter.clusterId
					);
					if (index >= 0) clusters.splice(index, 1);
					return { acknowledged: true };
				},
				async updateOne(
					filter: { modelKey?: string; clusterId?: number },
					update: { $set: Record<string, unknown> }
				) {
					const cluster = clusters.find(
						(item) => item.modelKey === filter.modelKey && item.clusterId === filter.clusterId
					);
					if (cluster) Object.assign(cluster, update.$set);
					return { acknowledged: true };
				}
			}
		} as unknown as MapCollections;

		const model = createMapModel(collections);
		const result = await model.removePointsForImage('a');

		expect(result).toEqual({ deleted: 1, modelKeys: ['m'] });
		expect(points.map((point) => point.imageId)).toEqual(['b', 'c']);
		expect(clusters.map((cluster) => [cluster.clusterId, cluster.size])).toEqual([
			[0, 1],
			[-1, 1]
		]);
		expect(meta).toMatchObject({ pointCount: 2, clusterCount: 1, noiseCount: 1 });
	});
});
