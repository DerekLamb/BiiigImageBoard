import { Binary } from 'mongodb';
import type { EmbeddingStore, EmbeddingUpsert } from '$lib/server/models/embeddingModel';
import { getEmbeddingModelDescriptor } from './modelRegistry';

/** Bundle format produced by `embedding-service/src/embedding_service/builder.py`. */
export const BUNDLE_FORMAT_VERSION = 1;

/** Rows are upserted in this many documents per `bulkWrite` by default. */
export const DEFAULT_BUNDLE_BATCH_SIZE = 256;

export interface BundleManifest {
	type: 'manifest';
	format_version: number;
	model_key: string;
	dim: number;
	dtype: string;
	device: string;
	model_name: string;
	model_revision: string;
	vis_tokens: number;
	count: number;
	created_at: string;
}

export interface BundleRow {
	type: 'row';
	uploadDate: string;
	filename: string;
	size: number;
	vector: string;
}

/** One image row as the importer needs it: identity + the real on-disk path. */
export interface BundleImageRef {
	_id: string;
	uploadDate: string;
	imagePath: string;
}

export interface BundleImageIndex {
	/**
	 * Load every image row once, keyed by `uploadDate`. The importer calls this
	 * a single time per bundle rather than querying per row.
	 */
	loadByUploadDate(): Promise<Map<string, BundleImageRef>>;
}

export interface BundleImporterDeps {
	embeddings: Pick<EmbeddingStore, 'upsertMany'>;
	images: BundleImageIndex;
	/** Stat the real prod file behind `imagePath` for its mtime/size. */
	fileStat: (path: string) => Promise<{ mtimeMs: number; size: number }>;
	batchSize?: number;
}

export interface BundleImportResult {
	imported: number;
	missing: number;
	failed: number;
	manifest: BundleManifest;
}

/** A bundle that cannot be trusted (bad manifest, format, or model identity). */
export class BundleImportError extends Error {
	readonly status = 400;
	constructor(message: string) {
		super(message);
		this.name = 'BundleImportError';
	}
}

function asString(value: unknown, field: string): string {
	if (typeof value !== 'string' || value.length === 0) {
		throw new BundleImportError(`bundle manifest field "${field}" must be a non-empty string`);
	}
	return value;
}

function asNumber(value: unknown, field: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new BundleImportError(`bundle manifest field "${field}" must be a number`);
	}
	return value;
}

/**
 * Parse and validate the manifest line. Rejects an unknown `model_key` (the
 * explicit Node registry is the source of truth) and a `dim` that disagrees with
 * that registry, so a bundle for a different model can never be imported.
 */
export function parseManifestLine(line: string): BundleManifest {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		throw new BundleImportError('bundle manifest line is not valid JSON');
	}

	if (typeof raw !== 'object' || raw === null || (raw as { type?: unknown }).type !== 'manifest') {
		throw new BundleImportError('bundle must start with a manifest line ({"type":"manifest",...})');
	}

	const record = raw as Record<string, unknown>;
	const manifest: BundleManifest = {
		type: 'manifest',
		format_version: asNumber(record.format_version, 'format_version'),
		model_key: asString(record.model_key, 'model_key'),
		dim: asNumber(record.dim, 'dim'),
		dtype: asString(record.dtype, 'dtype'),
		device: asString(record.device, 'device'),
		model_name: asString(record.model_name, 'model_name'),
		model_revision: asString(record.model_revision, 'model_revision'),
		vis_tokens: asNumber(record.vis_tokens, 'vis_tokens'),
		count: asNumber(record.count, 'count'),
		created_at: asString(record.created_at, 'created_at')
	};

	if (manifest.format_version !== BUNDLE_FORMAT_VERSION) {
		throw new BundleImportError(
			`unsupported bundle format_version ${manifest.format_version}; expected ${BUNDLE_FORMAT_VERSION}`
		);
	}
	if (!Number.isInteger(manifest.dim) || manifest.dim <= 0) {
		throw new BundleImportError(`bundle dim must be a positive integer, got ${manifest.dim}`);
	}

	let descriptorDim: number;
	try {
		descriptorDim = getEmbeddingModelDescriptor(manifest.model_key).dim;
	} catch {
		throw new BundleImportError(
			`bundle model_key "${manifest.model_key}" is not a known model key`
		);
	}
	if (descriptorDim !== manifest.dim) {
		throw new BundleImportError(
			`bundle dim ${manifest.dim} does not match registry dim ${descriptorDim} for ${manifest.model_key}`
		);
	}

	return manifest;
}

export function parseRowLine(line: string): BundleRow {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		throw new BundleImportError('bundle row line is not valid JSON');
	}

	if (typeof raw !== 'object' || raw === null || (raw as { type?: unknown }).type !== 'row') {
		throw new BundleImportError('unexpected non-row line in bundle');
	}

	const record = raw as Record<string, unknown>;
	return {
		type: 'row',
		uploadDate: asString(record.uploadDate, 'uploadDate'),
		filename: asString(record.filename, 'filename'),
		size: asNumber(record.size, 'size'),
		vector: asString(record.vector, 'vector')
	};
}

function toAsyncIterable(lines: AsyncIterable<string> | Iterable<string>): AsyncIterable<string> {
	if (typeof (lines as AsyncIterable<string>)[Symbol.asyncIterator] === 'function') {
		return lines as AsyncIterable<string>;
	}
	return (async function* () {
		for (const line of lines as Iterable<string>) yield line;
	})();
}

/**
 * Pull the manifest line off the front of a bundle stream. Validates the
 * manifest against the Node registry and returns it alongside an iterator over
 * the remaining lines, so a caller can check every shard's manifest before any
 * row is written.
 */
async function splitManifest(
	lines: AsyncIterable<string> | Iterable<string>
): Promise<{ manifest: BundleManifest; rows: AsyncIterable<string> }> {
	const iterator = toAsyncIterable(lines)[Symbol.asyncIterator]();
	let first: string | null = null;
	for (;;) {
		const next = await iterator.next();
		if (next.done) break;
		const trimmed = next.value.trim();
		if (trimmed.length === 0) continue;
		first = trimmed;
		break;
	}
	if (first === null) {
		throw new BundleImportError('bundle is empty: no manifest line found');
	}
	const manifest = parseManifestLine(first);
	async function* remaining(): AsyncIterable<string> {
		for (;;) {
			const next = await iterator.next();
			if (next.done) return;
			yield next.value;
		}
	}
	return { manifest, rows: remaining() };
}

/**
 * Build a bundle importer. Node stays the sole Mongo writer: the importer only
 * calls `embeddings.upsertMany`, keyed by `(imageId, modelKey)`, so re-importing
 * the same bundle updates the same rows instead of duplicating them.
 */
export function createBundleImporter(deps: BundleImporterDeps) {
	const batchSize = deps.batchSize ?? DEFAULT_BUNDLE_BATCH_SIZE;
	if (!Number.isInteger(batchSize) || batchSize <= 0) {
		throw new BundleImportError('batchSize must be a positive integer');
	}

	async function importRows(
		rows: AsyncIterable<string>,
		manifest: BundleManifest,
		imageIndex: Map<string, BundleImageRef>
	): Promise<Pick<BundleImportResult, 'imported' | 'missing' | 'failed'>> {
		let imported = 0;
		let missing = 0;
		let failed = 0;
		let pending: EmbeddingUpsert[] = [];

		const flush = async () => {
			if (pending.length === 0) return;
			const batch = pending;
			pending = [];
			await deps.embeddings.upsertMany(batch);
			imported += batch.length;
		};

		for await (const line of rows) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;

			let row: BundleRow;
			try {
				row = parseRowLine(trimmed);
			} catch {
				failed += 1;
				continue;
			}

			const image = imageIndex.get(row.uploadDate);
			if (!image) {
				missing += 1;
				continue;
			}

			const vectorBuffer = Buffer.from(row.vector, 'base64');
			if (vectorBuffer.length !== manifest.dim * 2) {
				failed += 1;
				continue;
			}

			let stat: { mtimeMs: number; size: number };
			try {
				stat = await deps.fileStat(image.imagePath);
			} catch {
				failed += 1;
				continue;
			}

			pending.push({
				imageId: image._id,
				modelKey: manifest.model_key,
				dim: manifest.dim,
				vector: new Binary(vectorBuffer),
				sourceMtimeMs: stat.mtimeMs,
				sourceSize: stat.size,
				updatedAt: new Date().toISOString()
			});
			if (pending.length >= batchSize) {
				await flush();
			}
		}

		await flush();
		return { imported, missing, failed };
	}

	async function importBundle(
		lines: AsyncIterable<string> | Iterable<string>
	): Promise<BundleImportResult> {
		const { manifest, rows } = await splitManifest(lines);
		const imageIndex = await deps.images.loadByUploadDate();
		const counts = await importRows(rows, manifest, imageIndex);
		return { ...counts, manifest };
	}

	/**
	 * Import an ordered list of shard line-streams (`bundle-0001.jsonl.gz`, ...)
	 * as one logical bundle. Every shard manifest must validate, and shards must
	 * agree on `model_key` and `dim`; a disagreement throws before any row is
	 * written. Counts are aggregated and the first manifest is returned.
	 */
	async function importBundles(
		streams: Array<AsyncIterable<string> | Iterable<string>>
	): Promise<BundleImportResult> {
		if (streams.length === 0) {
			throw new BundleImportError('no bundles to import');
		}

		const splits: Array<{ manifest: BundleManifest; rows: AsyncIterable<string> }> = [];
		for (const stream of streams) {
			splits.push(await splitManifest(stream));
		}

		const manifest = splits[0].manifest;
		for (let index = 1; index < splits.length; index += 1) {
			if (splits[index].manifest.model_key !== manifest.model_key) {
				throw new BundleImportError(
					`shard ${index + 1} model_key "${splits[index].manifest.model_key}" disagrees with "${manifest.model_key}"`
				);
			}
			if (splits[index].manifest.dim !== manifest.dim) {
				throw new BundleImportError(
					`shard ${index + 1} dim ${splits[index].manifest.dim} disagrees with ${manifest.dim}`
				);
			}
		}

		const imageIndex = await deps.images.loadByUploadDate();
		let imported = 0;
		let missing = 0;
		let failed = 0;
		for (const split of splits) {
			const counts = await importRows(split.rows, split.manifest, imageIndex);
			imported += counts.imported;
			missing += counts.missing;
			failed += counts.failed;
		}
		return { imported, missing, failed, manifest };
	}

	return { importBundle, importBundles };
}

export type BundleImporter = ReturnType<typeof createBundleImporter>;
