import { Binary } from 'mongodb';
import { EmbeddingModel, type EmbeddingStore } from '$lib/server/models/embeddingModel';
import { ImageModel, type AppImageData } from '$lib/server/models/imageModel';
import { decodeFp16 } from './fp16';
import { getEmbeddingModel, getEmbeddingModelDescriptor } from './modelRegistry';
import { EmbeddingServiceError } from './serviceClient';
import type { EmbeddingModel as EmbeddingModelInterface } from './types';
import { topKByDot, vectorIndex, type ModelIndex, type VectorIndex } from './vectorIndex';

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
export const MAX_SEARCH_OFFSET = 1000;

/** A caller/parameter error; the route maps this to HTTP 400. */
export class SearchValidationError extends Error {
	readonly status = 400;
	constructor(message: string) {
		super(message);
		this.name = 'SearchValidationError';
	}
}

/** The embedding sidecar failed or is unreachable; the route maps this to 502/503. */
export class SearchUnavailableError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = 'SearchUnavailableError';
		this.status = status;
	}
}

export interface SearchResult {
	imageId: string;
	score: number;
	image: AppImageData;
}

export interface SearchServiceDeps {
	embeddings: Pick<EmbeddingStore, 'getByImageId'>;
	images: Pick<typeof ImageModel, 'getImagesByIds'>;
	index: VectorIndex;
	getModel: (modelKey: string) => EmbeddingModelInterface;
}

function binaryToBuffer(value: Binary): Buffer {
	return Buffer.isBuffer(value.buffer) ? value.buffer : Buffer.from(value.buffer);
}

/** Parse a raw query-string integer. Non-numeric input becomes NaN so the validator rejects it. */
export function parseSearchInteger(raw: string | null): number | undefined {
	if (raw === null || raw === '') return undefined;
	return Number.isFinite(Number(raw)) ? Number(raw) : Number.NaN;
}

function validatePaging(
	limit: number | undefined,
	offset: number | undefined
): { limit: number; offset: number } {
	const resolvedLimit = limit ?? DEFAULT_SEARCH_LIMIT;
	if (!Number.isInteger(resolvedLimit) || resolvedLimit <= 0 || resolvedLimit > MAX_SEARCH_LIMIT) {
		throw new SearchValidationError(`limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`);
	}
	const resolvedOffset = offset ?? 0;
	if (
		!Number.isInteger(resolvedOffset) ||
		resolvedOffset < 0 ||
		resolvedOffset > MAX_SEARCH_OFFSET
	) {
		throw new SearchValidationError(`offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}`);
	}
	return { limit: resolvedLimit, offset: resolvedOffset };
}

function assertKnownModel(modelKey: string): void {
	try {
		getEmbeddingModelDescriptor(modelKey);
	} catch (error) {
		throw new SearchValidationError(error instanceof Error ? error.message : String(error));
	}
}

function toUnavailableError(error: unknown): SearchUnavailableError {
	if (error instanceof EmbeddingServiceError) {
		// An upstream 5xx means we could not reach/use the sidecar; surface it as
		// a gateway failure. A 4xx is a sidecar-side validation bug too, but keep
		// its status so it is not mistaken for an outage.
		const status = error.status >= 500 ? 502 : error.status;
		return new SearchUnavailableError(status, `Embedding service error: ${error.message}`);
	}
	return new SearchUnavailableError(503, 'Embedding service is unavailable');
}

export function createSearchService(deps: SearchServiceDeps) {
	async function joinMetadata(index: ModelIndex, matches: ReturnType<typeof topKByDot>) {
		if (matches.length === 0) return [];

		const imageIds = matches.map((match) => index.ids[match.index]);
		const images = await deps.images.getImagesByIds(imageIds);
		const byId = new Map(images.map((image) => [String(image._id), image]));

		const results: SearchResult[] = [];
		for (const match of matches) {
			const imageId = index.ids[match.index];
			const image = byId.get(imageId);
			// A vector whose image row was deleted should not surface as a result.
			if (!image) continue;
			results.push({ imageId, score: match.score, image });
		}
		return results;
	}

	/**
	 * Rank, join, then page. An embedding row can outlive the image it points at,
	 * so slicing a fixed top-(offset+limit) before joining loses rows to orphaned
	 * ids (a short page, and offsets that skip valid items). Expand the candidate
	 * set until enough joined rows survive - bounded by the index size - then
	 * slice the requested page.
	 */
	async function rankedPage(
		index: ModelIndex,
		query: Float32Array,
		paging: { limit: number; offset: number },
		excludeId?: string
	): Promise<SearchResult[]> {
		const total = index.ids.length;
		const target = paging.offset + paging.limit;
		let candidateSize = Math.min(total, target);
		let joined = await joinMetadata(
			index,
			topKByDot(query, index.matrix, index.ids, candidateSize, 0, excludeId)
		);
		while (joined.length < target && candidateSize < total) {
			candidateSize = Math.min(total, candidateSize * 2);
			joined = await joinMetadata(
				index,
				topKByDot(query, index.matrix, index.ids, candidateSize, 0, excludeId)
			);
		}
		return joined.slice(paging.offset, paging.offset + paging.limit);
	}

	async function similarImages(
		imageId: string,
		modelKey: string,
		limit?: number,
		offset?: number
	): Promise<SearchResult[]> {
		if (typeof imageId !== 'string' || imageId.trim() === '') {
			throw new SearchValidationError('imageId is required');
		}
		const paging = validatePaging(limit, offset);
		assertKnownModel(modelKey);

		const source = await deps.embeddings.getByImageId(imageId, modelKey);
		if (!source) {
			// Not embedded for this model yet; the route chooses how to render this.
			return [];
		}

		const index = await deps.index.getModelIndex(modelKey);
		const query = decodeFp16(binaryToBuffer(source.vector));
		return rankedPage(index, query, paging, imageId);
	}

	async function semanticSearch(
		query: string,
		modelKey: string,
		limit?: number,
		offset?: number
	): Promise<SearchResult[]> {
		const trimmed = typeof query === 'string' ? query.trim() : '';
		if (trimmed.length === 0) {
			throw new SearchValidationError('q must be a non-empty string');
		}
		const paging = validatePaging(limit, offset);
		assertKnownModel(modelKey);

		const index = await deps.index.getModelIndex(modelKey);
		if (index.ids.length === 0) {
			// Nothing embedded for this model; no need to call the sidecar.
			return [];
		}

		let vectors: Float32Array[];
		try {
			vectors = await deps.getModel(modelKey).embedTexts([trimmed], 'search');
		} catch (error) {
			throw toUnavailableError(error);
		}

		const queryVector = vectors[0];
		if (!queryVector) {
			throw new SearchUnavailableError(503, 'Embedding service returned no vector');
		}

		return rankedPage(index, queryVector, paging);
	}

	return { similarImages, semanticSearch };
}

export const searchService = createSearchService({
	embeddings: EmbeddingModel,
	images: ImageModel,
	index: vectorIndex,
	getModel: getEmbeddingModel
});

export const similarImages = searchService.similarImages;
export const semanticSearch = searchService.semanticSearch;
