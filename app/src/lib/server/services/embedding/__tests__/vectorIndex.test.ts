import { describe, expect, it } from 'vitest';
import { Binary, ObjectId } from 'mongodb';
import type { EmbeddingDoc, EmbeddingIndexVersion } from '$lib/server/models/embeddingModel';
import { encodeFp16 } from '../fp16';
import {
	buildModelIndex,
	createVectorIndex,
	topKByDot,
	type VectorIndexStore
} from '../vectorIndex';

const MODEL_KEY = 'embeddinggemma-2_vis16_d4';

function makeDoc(
	imageId: string,
	values: number[],
	updatedAt = '2024-01-01T00:00:00.000Z'
): EmbeddingDoc {
	return {
		_id: new ObjectId(),
		imageId,
		modelKey: MODEL_KEY,
		dim: values.length,
		vector: new Binary(encodeFp16(new Float32Array(values))),
		sourceMtimeMs: 0,
		sourceSize: 0,
		updatedAt
	};
}

describe('buildModelIndex', () => {
	it('decodes fp16 rows and l2-normalizes each row once', () => {
		const index = buildModelIndex([makeDoc('a', [3, 4]), makeDoc('b', [0, 2])], MODEL_KEY);

		expect(index.ids).toEqual(['a', 'b']);
		expect(index.dim).toBe(2);
		expect(Array.from(index.matrix.slice(0, 2))).toEqual([0.6000000238418579, 0.800000011920929]);
		expect(Array.from(index.matrix.slice(2, 4))).toEqual([0, 1]);
	});

	it('returns an empty index when there are no rows', () => {
		const index = buildModelIndex([], MODEL_KEY);
		expect(index).toEqual({ modelKey: MODEL_KEY, ids: [], matrix: new Float32Array(0), dim: 0 });
	});

	it('rejects rows whose dim disagrees with the first row', () => {
		expect(() =>
			buildModelIndex([makeDoc('a', [1, 0]), makeDoc('b', [1, 0, 0])], MODEL_KEY)
		).toThrow('Embedding dim mismatch for image b: expected 2, got 3');
	});
});

describe('topKByDot', () => {
	const index = buildModelIndex(
		[makeDoc('x', [1, 0]), makeDoc('y', [0, 1]), makeDoc('z', [0.9, 0.1])],
		MODEL_KEY
	);

	it('orders matches by descending cosine and stops at k', () => {
		const matches = topKByDot(new Float32Array([1, 0]), index.matrix, index.ids, 2);
		expect(matches.map((match) => index.ids[match.index])).toEqual(['x', 'z']);
		expect(matches[0].score).toBeCloseTo(1, 6);
		expect(matches[1].score).toBeCloseTo(0.9938837, 4);
	});

	it('applies offset after ranking', () => {
		const matches = topKByDot(new Float32Array([1, 0]), index.matrix, index.ids, 1, 1);
		expect(matches.map((match) => index.ids[match.index])).toEqual(['z']);
	});

	it('excludes the requested id for self-exclusion', () => {
		const matches = topKByDot(new Float32Array([1, 0]), index.matrix, index.ids, 3, 0, 'x');
		expect(matches.map((match) => index.ids[match.index])).toEqual(['z', 'y']);
	});

	it('returns every row for k > n and nothing for an empty index', () => {
		const matches = topKByDot(new Float32Array([1, 0]), index.matrix, index.ids, 99);
		expect(matches).toHaveLength(3);
		expect(topKByDot(new Float32Array([1, 0]), new Float32Array(0), [], 5)).toEqual([]);
	});

	it('rejects a query with the wrong dimensionality', () => {
		expect(() => topKByDot(new Float32Array([1, 0, 0]), index.matrix, index.ids, 1)).toThrow(
			'Query length 3 does not match index dim 2'
		);
	});
});

describe('createVectorIndex cache', () => {
	function memoryStore(docs: EmbeddingDoc[]) {
		let version: EmbeddingIndexVersion = { count: docs.length, latestUpdatedAt: null };
		let reads = 0;
		const store: VectorIndexStore = {
			async getAllForModel() {
				reads += 1;
				return docs;
			},
			async getIndexVersion() {
				return version;
			}
		};
		return {
			store,
			getReads: () => reads,
			setVersion: (next: EmbeddingIndexVersion) => {
				version = next;
			}
		};
	}

	it('reuses the cached index while the version fingerprint is stable', async () => {
		const memory = memoryStore([makeDoc('a', [1, 0])]);
		const index = createVectorIndex(memory.store);

		await index.getModelIndex(MODEL_KEY);
		await index.getModelIndex(MODEL_KEY);
		expect(memory.getReads()).toBe(1);
	});

	it('rebuilds when count or latestUpdatedAt changes', async () => {
		const memory = memoryStore([makeDoc('a', [1, 0])]);
		const index = createVectorIndex(memory.store);

		await index.getModelIndex(MODEL_KEY);
		memory.setVersion({ count: 1, latestUpdatedAt: '2024-02-01T00:00:00.000Z' });
		await index.getModelIndex(MODEL_KEY);
		expect(memory.getReads()).toBe(2);
	});

	it('invalidateModelIndex forces a rebuild', async () => {
		const memory = memoryStore([makeDoc('a', [1, 0])]);
		const index = createVectorIndex(memory.store);

		await index.getModelIndex(MODEL_KEY);
		index.invalidateModelIndex(MODEL_KEY);
		await index.getModelIndex(MODEL_KEY);
		expect(memory.getReads()).toBe(2);
	});
});
