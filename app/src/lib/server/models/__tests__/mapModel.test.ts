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
