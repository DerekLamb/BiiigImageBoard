import { describe, expect, it, vi } from 'vitest';
import {
	BUNDLE_FORMAT_VERSION,
	BundleImportError,
	createBundleImporter,
	parseManifestLine,
	parseRowLine,
	type BundleImageRef
} from '../bundleImport';
import type { EmbeddingUpsert } from '$lib/server/models/embeddingModel';
import { encodeFp16 } from '../fp16';

// The registry exposes a single model key, so a cross-shard disagreement can
// only be exercised by adding a second (differently-sized) key here. Real keys
// fall through to the actual registry.
vi.mock('../modelRegistry', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../modelRegistry')>();
	return {
		...actual,
		getEmbeddingModelDescriptor: (modelKey: string) => {
			if (modelKey === 'tests-alt_vis8_d8') {
				return {
					modelKey,
					dim: 8,
					visionTokens: 8,
					serviceUrl: 'http://127.0.0.1:8001',
					description: 'test alt model',
					prefix: { search: '', clustering: '', similarity: '', document: '' }
				};
			}
			return actual.getEmbeddingModelDescriptor(modelKey);
		}
	};
});

const MODEL_KEY = 'embeddinggemma-2_vis280_d768';
const DIM = 768;
const ALT_MODEL_KEY = 'tests-alt_vis8_d8';
const ALT_DIM = 8;

function manifestLine(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		type: 'manifest',
		format_version: BUNDLE_FORMAT_VERSION,
		model_key: MODEL_KEY,
		dim: DIM,
		dtype: 'fp32',
		device: 'cuda',
		model_name: 'google/embeddinggemma-2',
		model_revision: 'main',
		vis_tokens: 280,
		count: 1,
		created_at: '2024-01-01T00:00:00Z',
		...overrides
	});
}

function rowLine(uploadDate: string, vectorBytes = DIM * 2): string {
	const vector = encodeFp16(new Float32Array(DIM).fill(0.5));
	const buffer = vectorBytes === DIM * 2 ? vector : Buffer.alloc(vectorBytes, 1);
	return JSON.stringify({
		type: 'row',
		uploadDate,
		filename: `${uploadDate}.jpg`,
		size: buffer.length,
		vector: buffer.toString('base64')
	});
}

function createRecordingStore() {
	const docs = new Map<string, EmbeddingUpsert>();
	const calls: number[] = [];
	return {
		docs,
		calls,
		async upsertMany(records: EmbeddingUpsert[]) {
			calls.push(records.length);
			for (const record of records) {
				docs.set(`${record.imageId}|${record.modelKey}`, record);
			}
			return { upserted: records.length, modified: 0 };
		}
	};
}

function createImageIndex(images: BundleImageRef[]) {
	let loads = 0;
	return {
		get loads() {
			return loads;
		},
		async loadByUploadDate() {
			loads += 1;
			return new Map(images.map((image) => [image.uploadDate, image]));
		}
	};
}

function createFileStat(stats: Record<string, { mtimeMs: number; size: number }>) {
	return async (path: string) => {
		const entry = stats[path];
		if (!entry) throw new Error(`ENOENT: ${path}`);
		return entry;
	};
}

const IMAGES: BundleImageRef[] = [
	{ _id: 'id-1000', uploadDate: '1000', imagePath: 'images/1000.jpg' },
	{ _id: 'id-1001', uploadDate: '1001', imagePath: 'images/1001.jpg' },
	{ _id: 'id-1002', uploadDate: '1002', imagePath: 'images/1002.jpg' }
];

/** A shard stream: manifest line + its rows, exactly like bundle-NNNN.jsonl.gz. */
function shard(rows: string[], overrides: Record<string, unknown> = {}): string[] {
	return [manifestLine({ count: rows.length, ...overrides }), ...rows];
}

const STATS = {
	'images/1000.jpg': { mtimeMs: 11, size: 101 },
	'images/1001.jpg': { mtimeMs: 12, size: 102 },
	'images/1002.jpg': { mtimeMs: 13, size: 103 }
};

describe('createBundleImporter.importBundles', () => {
	it('aggregates imported/missing/failed across shards and loads the index once', async () => {
		const store = createRecordingStore();
		const images = createImageIndex(IMAGES);
		const importer = createBundleImporter({
			embeddings: store,
			images,
			fileStat: createFileStat(STATS)
		});

		const result = await importer.importBundles([
			shard([rowLine('1000'), rowLine('1001'), rowLine('9999')]),
			shard([rowLine('1002')])
		]);

		expect(result).toMatchObject({ imported: 3, missing: 1, failed: 0 });
		expect(result.manifest.model_key).toBe(MODEL_KEY);
		expect(images.loads).toBe(1);
		expect(store.docs.size).toBe(3);
	});

	it('rejects a shard whose model_key disagrees with the first shard', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		await expect(
			importer.importBundles([
				shard([rowLine('1000')]),
				shard([rowLine('1001')], { model_key: ALT_MODEL_KEY, dim: ALT_DIM })
			])
		).rejects.toThrow(/disagrees with/);
		// Validated before any row is written.
		expect(store.docs.size).toBe(0);
	});

	it('rejects a shard whose dim disagrees with the registry', async () => {
		const importer = createBundleImporter({
			embeddings: createRecordingStore(),
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		await expect(
			importer.importBundles([shard([rowLine('1000')]), shard([rowLine('1001')], { dim: 4 })])
		).rejects.toThrow(/does not match registry dim/);
	});

	it('is idempotent across a sharded re-import', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		const shards = [shard([rowLine('1000'), rowLine('1001')]), shard([rowLine('1002')])];
		const first = await importer.importBundles(shards);
		const sizeAfterFirst = store.docs.size;
		const second = await importer.importBundles(shards);

		expect(first.imported).toBe(3);
		expect(second.imported).toBe(3);
		expect(store.docs.size).toBe(sizeAfterFirst);
	});

	it('rejects an empty shard list', async () => {
		const importer = createBundleImporter({
			embeddings: createRecordingStore(),
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		await expect(importer.importBundles([])).rejects.toThrow(/no bundles to import/);
	});
});

describe('parseManifestLine', () => {
	it('accepts a manifest for a registry model', () => {
		const manifest = parseManifestLine(manifestLine());
		expect(manifest.model_key).toBe(MODEL_KEY);
		expect(manifest.dim).toBe(DIM);
	});

	it('rejects an unknown model_key', () => {
		expect(() =>
			parseManifestLine(manifestLine({ model_key: 'embeddinggemma-2_vis16_d4' }))
		).toThrow(BundleImportError);
	});

	it('rejects a dim that disagrees with the registry', () => {
		expect(() => parseManifestLine(manifestLine({ dim: 4 }))).toThrow(
			/does not match registry dim/
		);
	});

	it('rejects an unsupported format_version', () => {
		expect(() => parseManifestLine(manifestLine({ format_version: 2 }))).toThrow(
			/unsupported bundle format_version/
		);
	});

	it('rejects a non-manifest first line', () => {
		expect(() => parseManifestLine(rowLine('1000'))).toThrow(/must start with a manifest/);
	});
});

describe('parseRowLine', () => {
	it('parses a row', () => {
		const row = parseRowLine(rowLine('1000'));
		expect(row).toMatchObject({ type: 'row', uploadDate: '1000', filename: '1000.jpg' });
	});
});

describe('createBundleImporter', () => {
	it('imports rows, stats the real files, and reports the manifest', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		const result = await importer.importBundle([manifestLine(), rowLine('1000'), rowLine('1001')]);

		expect(result).toMatchObject({ imported: 2, missing: 0, failed: 0 });
		expect(result.manifest.model_key).toBe(MODEL_KEY);
		expect(store.docs.get('id-1000|' + MODEL_KEY)).toMatchObject({
			imageId: 'id-1000',
			dim: DIM,
			sourceMtimeMs: 11,
			sourceSize: 101
		});
	});

	it('skips rows whose image is missing', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex([IMAGES[0]]),
			fileStat: createFileStat(STATS)
		});

		const result = await importer.importBundle([manifestLine(), rowLine('1000'), rowLine('9999')]);

		expect(result).toMatchObject({ imported: 1, missing: 1, failed: 0 });
		expect(store.docs.size).toBe(1);
	});

	it('upserts in batches and loads the image index once', async () => {
		const store = createRecordingStore();
		const images = createImageIndex(IMAGES);
		const importer = createBundleImporter({
			embeddings: store,
			images,
			fileStat: createFileStat(STATS),
			batchSize: 2
		});

		const result = await importer.importBundle([
			manifestLine(),
			rowLine('1000'),
			rowLine('1001'),
			rowLine('1002')
		]);

		expect(result.imported).toBe(3);
		expect(store.calls).toEqual([2, 1]);
		expect(images.loads).toBe(1);
	});

	it('is idempotent: re-importing updates the same rows', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		const lines = [manifestLine(), rowLine('1000'), rowLine('1001')];
		const first = await importer.importBundle(lines);
		const sizeAfterFirst = store.docs.size;
		const second = await importer.importBundle(lines);

		expect(first.imported).toBe(2);
		expect(second.imported).toBe(2);
		expect(store.docs.size).toBe(sizeAfterFirst);
	});

	it('counts a wrong-length vector as failed', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		const result = await importer.importBundle([
			manifestLine(),
			rowLine('1000', 12),
			rowLine('1001')
		]);

		expect(result).toMatchObject({ imported: 1, missing: 0, failed: 1 });
	});

	it('counts a stat failure as failed', async () => {
		const store = createRecordingStore();
		const importer = createBundleImporter({
			embeddings: store,
			images: createImageIndex(IMAGES),
			fileStat: createFileStat({})
		});

		const result = await importer.importBundle([manifestLine(), rowLine('1000')]);

		expect(result).toMatchObject({ imported: 0, missing: 0, failed: 1 });
	});

	it('rejects an empty bundle', async () => {
		const importer = createBundleImporter({
			embeddings: createRecordingStore(),
			images: createImageIndex(IMAGES),
			fileStat: createFileStat(STATS)
		});

		await expect(importer.importBundle([])).rejects.toThrow(/no manifest line/);
	});

	it('rejects an invalid batchSize', () => {
		expect(() =>
			createBundleImporter({
				embeddings: createRecordingStore(),
				images: createImageIndex(IMAGES),
				fileStat: createFileStat(STATS),
				batchSize: 0
			})
		).toThrow(BundleImportError);
	});
});
