import { describe, expect, it } from 'vitest';
import { Binary, ObjectId } from 'mongodb';
import type {
	EmbeddingDoc,
	EmbeddingIndexVersion,
	EmbeddingStore
} from '$lib/server/models/embeddingModel';
import type { AppImageData } from '$lib/server/models/imageModel';
import { encodeFp16 } from '../fp16';
import { EmbeddingServiceError } from '../serviceClient';
import {
	createSearchService,
	SearchUnavailableError,
	SearchValidationError,
	type SearchServiceDeps
} from '../searchService';
import type { EmbeddingModel as EmbeddingModelInterface } from '../types';
import { createVectorIndex, type VectorIndexStore } from '../vectorIndex';

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';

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

function makeImage(id: string): AppImageData {
	return {
		_id: id,
		type: 'image',
		originalName: `${id}.png`,
		sanitizedFilename: `${id}.png`,
		imagePath: `/images/${id}.png`,
		uploadDate: '2024-01-01T00:00:00.000Z',
		group: [],
		tags: []
	};
}

function makeTextModel(
	dim: number,
	queryVector: number[],
	failure?: unknown
): EmbeddingModelInterface {
	return {
		descriptor: {
			modelKey: MODEL_KEY,
			dim,
			visionTokens: 16,
			serviceUrl: 'http://fake',
			prefix: { search: '', clustering: '', similarity: '', document: '' }
		},
		async embedImages() {
			return [];
		},
		async embedTexts() {
			if (failure) throw failure;
			return [new Float32Array(queryVector)];
		}
	};
}

function memoryStore(docs: EmbeddingDoc[]): EmbeddingStore & { version: EmbeddingIndexVersion } {
	const byId = new Map(docs.map((doc) => [doc.imageId, doc]));
	const store: EmbeddingStore & { version: EmbeddingIndexVersion } = {
		version: { count: docs.length, latestUpdatedAt: null } as EmbeddingIndexVersion,
		async upsertMany() {
			return { upserted: 0, modified: 0 };
		},
		async getByImageId(imageId: string, modelKey: string) {
			const doc = byId.get(imageId);
			return doc && doc.modelKey === modelKey ? doc : null;
		},
		async getAllForModel(modelKey: string) {
			return docs.filter((doc) => doc.modelKey === modelKey);
		},
		async countForModel(modelKey: string) {
			return docs.filter((doc) => doc.modelKey === modelKey).length;
		},
		async getIndexVersion() {
			return store.version;
		},
		async deleteForImage() {
			return 0;
		},
		async deleteForModel() {
			return 0;
		}
	};
	return store;
}

function buildService(options: {
	docs: EmbeddingDoc[];
	images: AppImageData[];
	model: EmbeddingModelInterface;
}) {
	const embeddings = memoryStore(options.docs);
	const indexStore: VectorIndexStore = {
		getAllForModel: (modelKey) => embeddings.getAllForModel(modelKey),
		getIndexVersion: () => embeddings.getIndexVersion(MODEL_KEY)
	};
	const deps: SearchServiceDeps = {
		embeddings,
		images: {
			async getImagesByIds(ids: string[]) {
				return options.images.filter((image) => ids.includes(String(image._id)));
			}
		},
		index: createVectorIndex(indexStore),
		getModel: () => options.model
	};
	return createSearchService(deps);
}

const docs = [
	makeDoc('a', [1, 0, 0, 0]),
	makeDoc('b', [0, 1, 0, 0]),
	makeDoc('c', [0.8, 0.6, 0, 0])
];
const images = [makeImage('a'), makeImage('b'), makeImage('c')];

describe('semanticSearch ranking (M2 proof)', () => {
	it('ranks the image aligned with the query first with a descending finite score order', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [1, 0, 0, 0]) });
		const results = await service.semanticSearch('cat', MODEL_KEY);

		expect(results.map((result) => result.imageId)).toEqual(['a', 'c', 'b']);
		expect(results[0].score).toBeCloseTo(1, 6);
		expect(results[1].score).toBeCloseTo(0.8, 3);
		expect(results[2].score).toBeCloseTo(0, 6);
		for (const result of results) {
			expect(Number.isFinite(result.score)).toBe(true);
		}
		for (let i = 1; i < results.length; i += 1) {
			expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
		}
		expect(results[0].image).toEqual(makeImage('a'));
	});

	it('returns an empty result set without calling the sidecar when nothing is embedded', async () => {
		const service = buildService({ docs: [], images: [], model: makeTextModel(4, [1, 0, 0, 0]) });
		expect(await service.semanticSearch('cat', MODEL_KEY)).toEqual([]);
	});
});

describe('similarImages', () => {
	it('ranks the rest of the index and excludes the source image', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [0, 0, 0, 0]) });
		const results = await service.similarImages('a', MODEL_KEY);

		expect(results.map((result) => result.imageId)).toEqual(['c', 'b']);
	});

	it('returns [] when the image has no stored vector for the model', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [0, 0, 0, 0]) });
		expect(await service.similarImages('missing', MODEL_KEY)).toEqual([]);
	});
});

describe('pagination over orphaned embeddings', () => {
	// b and d have vectors but no image row (the image was deleted after embed).
	const orphanDocs = [
		makeDoc('a', [1, 0, 0, 0]),
		makeDoc('b', [0.95, 0.05, 0, 0]),
		makeDoc('c', [0.8, 0.2, 0, 0]),
		makeDoc('d', [0.7, 0.3, 0, 0]),
		makeDoc('e', [0.6, 0.4, 0, 0])
	];
	const presentImages = [makeImage('a'), makeImage('c'), makeImage('e')];

	it('fills the page past orphaned rows (semantic)', async () => {
		const service = buildService({
			docs: orphanDocs,
			images: presentImages,
			model: makeTextModel(4, [1, 0, 0, 0])
		});

		// Ranking is a, b, d, c, e; dropping the orphans leaves a, c, e.
		expect((await service.semanticSearch('cat', MODEL_KEY, 2, 1)).map((r) => r.imageId)).toEqual([
			'c',
			'e'
		]);
		expect((await service.semanticSearch('cat', MODEL_KEY, 2, 0)).map((r) => r.imageId)).toEqual([
			'a',
			'c'
		]);
	});

	it('does not skip valid rows when paging past orphans (similar)', async () => {
		const service = buildService({
			docs: orphanDocs,
			images: presentImages,
			model: makeTextModel(4, [0, 0, 0, 0])
		});

		// Excluding the source 'a', the surviving ranking is c, e.
		expect((await service.similarImages('a', MODEL_KEY, 1, 1)).map((r) => r.imageId)).toEqual([
			'e'
		]);
	});
});

describe('validation', () => {
	it('rejects an empty or whitespace query', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [1, 0, 0, 0]) });
		await expect(service.semanticSearch('   ', MODEL_KEY)).rejects.toBeInstanceOf(
			SearchValidationError
		);
	});

	it('rejects an unknown modelKey', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [1, 0, 0, 0]) });
		await expect(service.semanticSearch('cat', 'not-a-model')).rejects.toBeInstanceOf(
			SearchValidationError
		);
	});

	it('rejects out-of-range limit and offset values', async () => {
		const service = buildService({ docs, images, model: makeTextModel(4, [1, 0, 0, 0]) });
		await expect(service.semanticSearch('cat', MODEL_KEY, 0)).rejects.toBeInstanceOf(
			SearchValidationError
		);
		await expect(service.semanticSearch('cat', MODEL_KEY, 101)).rejects.toBeInstanceOf(
			SearchValidationError
		);
		await expect(service.semanticSearch('cat', MODEL_KEY, 1.5)).rejects.toBeInstanceOf(
			SearchValidationError
		);
		await expect(service.semanticSearch('cat', MODEL_KEY, 10, -1)).rejects.toBeInstanceOf(
			SearchValidationError
		);
		await expect(service.semanticSearch('cat', MODEL_KEY, 10, 1001)).rejects.toBeInstanceOf(
			SearchValidationError
		);
	});
});

describe('sidecar failure mapping', () => {
	it('maps an upstream 5xx to a 502 unavailable error', async () => {
		const service = buildService({
			docs,
			images,
			model: makeTextModel(4, [], new EmbeddingServiceError(500, 'boom'))
		});
		await expect(service.semanticSearch('cat', MODEL_KEY)).rejects.toMatchObject({
			name: 'SearchUnavailableError',
			status: 502
		});
	});

	it('maps a transport failure to a 503 unavailable error', async () => {
		const service = buildService({
			docs,
			images,
			model: makeTextModel(4, [], new TypeError('fetch failed'))
		});
		await expect(service.semanticSearch('cat', MODEL_KEY)).rejects.toBeInstanceOf(
			SearchUnavailableError
		);
	});
});
