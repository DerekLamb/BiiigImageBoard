import { Binary } from 'mongodb';
import {
	EmbeddingModel,
	type EmbeddingDoc,
	type EmbeddingIndexVersion,
	type EmbeddingStore
} from '$lib/server/models/embeddingModel';
import { decodeFp16 } from './fp16';
import { assertFinite, l2normalize } from './vectors';

/**
 * In-memory cosine index for one embedding model.
 *
 * Brute-force is deliberate: at the POC scale (10k-50k images, dim 768) the
 * whole model fits in ~30-150 MB as f32 and a full scan costs a few tens of
 * millions of multiply-adds per query - a vector database would add an
 * operational dependency for no measurable win. Revisit only if the library
 * grows by orders of magnitude.
 *
 * The cache is process-local. The Node server is the sole Mongo writer and
 * single-process for this feature, so there is no cross-process invalidation to
 * do; a second process would build (and periodically refresh) its own copy.
 */
export interface ModelIndex {
	modelKey: string;
	/** Image ids, aligned with the rows of `matrix`. */
	ids: string[];
	/** `n * dim` row-major float32; every row is L2-normalized at build time. */
	matrix: Float32Array;
	dim: number;
}

export interface DotMatch {
	/** Row index into the model index. */
	index: number;
	/** Cosine similarity; finite by construction. */
	score: number;
}

export type VectorIndexStore = Pick<EmbeddingStore, 'getAllForModel' | 'getIndexVersion'>;

export interface VectorIndex {
	getModelIndex(modelKey: string): Promise<ModelIndex>;
	invalidateModelIndex(modelKey: string): void;
}

function binaryToBuffer(value: Binary): Buffer {
	return Buffer.isBuffer(value.buffer) ? value.buffer : Buffer.from(value.buffer);
}

/**
 * Decode every stored fp16 row and normalize it once. Rows arrive normalized
 * from the service, but fp16 rounding leaves them a hair off unit length, so we
 * re-normalize at build time rather than on every query.
 */
export function buildModelIndex(docs: EmbeddingDoc[], modelKey: string): ModelIndex {
	if (docs.length === 0) {
		return { modelKey, ids: [], matrix: new Float32Array(0), dim: 0 };
	}

	const first = docs[0];
	const dim = first.dim;
	if (!Number.isInteger(dim) || dim <= 0) {
		throw new Error(`Embedding row for image ${first.imageId} has invalid dim ${String(dim)}`);
	}

	const ids = new Array<string>(docs.length);
	const matrix = new Float32Array(docs.length * dim);

	for (let row = 0; row < docs.length; row += 1) {
		const doc = docs[row];
		if (doc.dim !== dim) {
			throw new Error(
				`Embedding dim mismatch for image ${doc.imageId}: expected ${dim}, got ${String(doc.dim)}`
			);
		}
		const decoded = decodeFp16(binaryToBuffer(doc.vector));
		if (decoded.length !== dim) {
			throw new Error(
				`Embedding payload for image ${doc.imageId} decoded to ${decoded.length} values, expected ${dim}`
			);
		}
		assertFinite(decoded);
		matrix.set(l2normalize(decoded), row * dim);
		ids[row] = doc.imageId;
	}

	return { modelKey, ids, matrix, dim };
}

/**
 * Cosine top-k over an already-normalized matrix. Normalizes the query once;
 * rows are never re-normalized. `excludeId` skips one image (self-exclusion for
 * similar-images). `offset` pages through the ranked list.
 */
export function topKByDot(
	query: ArrayLike<number>,
	matrix: Float32Array,
	ids: string[],
	k: number,
	offset = 0,
	excludeId?: string
): DotMatch[] {
	const n = ids.length;
	if (n === 0) {
		return [];
	}
	const dim = matrix.length / n;
	if (!Number.isInteger(dim) || dim <= 0) {
		throw new Error(`Matrix length ${matrix.length} is not a multiple of ${n} ids`);
	}
	if (query.length !== dim) {
		throw new Error(`Query length ${query.length} does not match index dim ${dim}`);
	}
	assertFinite(query);

	const normalizedQuery = l2normalize(query);
	const excludeIndex = excludeId === undefined ? -1 : ids.indexOf(excludeId);

	const matches: DotMatch[] = [];
	for (let row = 0; row < n; row += 1) {
		if (row === excludeIndex) continue;
		let score = 0;
		const base = row * dim;
		for (let column = 0; column < dim; column += 1) {
			score += normalizedQuery[column] * matrix[base + column];
		}
		if (!Number.isFinite(score)) {
			throw new Error(`Cosine score for image ${ids[row]} is not finite`);
		}
		matches.push({ index: row, score });
	}

	matches.sort((left, right) => right.score - left.score);
	const start = Math.max(offset, 0);
	return matches.slice(start, start + Math.max(k, 0));
}

/**
 * Build a cache keyed by model. The version fingerprint is fetched before the
 * rows; a write that lands in between just means the next call sees a changed
 * fingerprint and rebuilds. That self-heal is cheaper than locking an index.
 */
export function createVectorIndex(store: VectorIndexStore): VectorIndex {
	const cache = new Map<string, { version: EmbeddingIndexVersion; index: ModelIndex }>();

	return {
		async getModelIndex(modelKey: string): Promise<ModelIndex> {
			const version = await store.getIndexVersion(modelKey);
			const cached = cache.get(modelKey);
			if (
				cached &&
				cached.version.count === version.count &&
				cached.version.latestUpdatedAt === version.latestUpdatedAt
			) {
				return cached.index;
			}

			const docs = await store.getAllForModel(modelKey);
			const index = buildModelIndex(docs, modelKey);
			cache.set(modelKey, { version, index });
			return index;
		},

		invalidateModelIndex(modelKey: string): void {
			cache.delete(modelKey);
		}
	};
}

export const vectorIndex = createVectorIndex(EmbeddingModel);

export const getModelIndex = vectorIndex.getModelIndex;
export const invalidateModelIndex = vectorIndex.invalidateModelIndex;
