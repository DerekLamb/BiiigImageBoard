import type {
	EmbeddingTask,
	EmbeddingServiceVectorResponse,
	MapFitRequest,
	MapFitResponse
} from './types';

const DEFAULT_TIMEOUT_MS =
	Number.parseInt(process.env.EMBEDDING_REQUEST_TIMEOUT_MS ?? '', 10) || 600_000;
export const DEFAULT_EMBEDDING_SERVICE_URL =
	process.env.EMBEDDING_SERVICE_URL || 'http://127.0.0.1:8001';
/**
 * Capability split: `/embed/*` may target a remote GPU/CPU embedding API while
 * `/map/fit` stays on the internal sidecar that can read Mongo. Both default to
 * `EMBEDDING_SERVICE_URL`, so existing single-service deployments are unchanged.
 */
export const DEFAULT_EMBEDDING_EMBED_URL =
	process.env.EMBEDDING_EMBED_URL || DEFAULT_EMBEDDING_SERVICE_URL;
export const DEFAULT_EMBEDDING_MAP_URL =
	process.env.EMBEDDING_MAP_URL || DEFAULT_EMBEDDING_SERVICE_URL;

export interface EmbeddingServiceClientOptions {
	/** Legacy fallback for both capabilities (kept for callers/tests). */
	baseUrl?: string;
	embedBaseUrl?: string;
	mapBaseUrl?: string;
	token?: string;
	embedToken?: string;
	mapToken?: string;
	timeoutMs?: number;
}

type ServiceCapability = 'embed' | 'map';

function trimBaseUrl(url: string): string {
	return url.replace(/\/+$/, '');
}

export class EmbeddingServiceError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = 'EmbeddingServiceError';
		this.status = status;
	}
}

export interface HealthResponse {
	ok: boolean;
	models: Array<{
		model_key: string;
		dim: number;
		modalities: string[];
	}>;
}

export class EmbeddingServiceClient {
	private readonly embedBaseUrl: string;
	private readonly mapBaseUrl: string;
	private readonly embedToken: string;
	private readonly mapToken: string;
	private readonly timeoutMs: number;

	constructor(options: EmbeddingServiceClientOptions = {}) {
		const legacyUrl = options.baseUrl || DEFAULT_EMBEDDING_SERVICE_URL;
		this.embedBaseUrl = trimBaseUrl(
			options.embedBaseUrl || process.env.EMBEDDING_EMBED_URL || legacyUrl
		);
		this.mapBaseUrl = trimBaseUrl(options.mapBaseUrl || process.env.EMBEDDING_MAP_URL || legacyUrl);
		const legacyToken = options.token || process.env.EMBEDDING_INTERNAL_TOKEN || '';
		this.embedToken = options.embedToken || process.env.EMBEDDING_EMBED_TOKEN || legacyToken;
		this.mapToken = options.mapToken || process.env.EMBEDDING_MAP_TOKEN || legacyToken;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	async health(): Promise<HealthResponse> {
		return this.request<HealthResponse>('embed', '/health', { method: 'GET' });
	}

	async embedTexts(
		modelKey: string,
		texts: string[],
		task: EmbeddingTask
	): Promise<EmbeddingServiceVectorResponse> {
		return this.request<EmbeddingServiceVectorResponse>('embed', '/embed/texts', {
			method: 'POST',
			body: JSON.stringify({ model_key: modelKey, task, texts })
		});
	}

	async embedImages(
		modelKey: string,
		images: { id: string; data: Buffer }[]
	): Promise<EmbeddingServiceVectorResponse> {
		return this.request<EmbeddingServiceVectorResponse>('embed', '/embed/images', {
			method: 'POST',
			body: JSON.stringify({
				model_key: modelKey,
				images: images.map((image) => ({
					id: image.id,
					data_b64: image.data.toString('base64')
				}))
			})
		});
	}

	async mapFit(input: MapFitRequest): Promise<MapFitResponse> {
		const body: Record<string, unknown> = { model_key: input.modelKey, mode: input.mode };
		if (input.params) {
			body.params = input.params;
		}
		if (input.newImages && input.newImages.length > 0) {
			body.new_images = input.newImages.map((image) => ({
				id: image.id,
				vector_fp16_b64: image.vectorFp16B64
			}));
		}
		return this.request<MapFitResponse>('map', '/map/fit', {
			method: 'POST',
			body: JSON.stringify(body)
		});
	}

	private async request<T>(
		capability: ServiceCapability,
		path: string,
		init: RequestInit
	): Promise<T> {
		const baseUrl = capability === 'map' ? this.mapBaseUrl : this.embedBaseUrl;
		const token = capability === 'map' ? this.mapToken : this.embedToken;
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await fetch(`${baseUrl}${path}`, {
				...init,
				signal: controller.signal,
				headers: {
					'Content-Type': 'application/json',
					'X-Internal-Token': token,
					...(init.headers || {})
				}
			});

			if (!response.ok) {
				throw await this.toServiceError(response);
			}

			return (await response.json()) as T;
		} catch (error) {
			if (error instanceof EmbeddingServiceError) {
				throw error;
			}
			if (error instanceof Error && error.name === 'AbortError') {
				throw new Error(`Embedding service request timed out after ${this.timeoutMs}ms`);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	}

	private async toServiceError(response: Response): Promise<EmbeddingServiceError> {
		let detail = `${response.status} ${response.statusText}`.trim();
		try {
			const payload = (await response.clone().json()) as { detail?: string };
			if (payload.detail) {
				detail = payload.detail;
			}
		} catch {
			const text = await response.clone().text();
			if (text) {
				detail = text;
			}
		}
		return new EmbeddingServiceError(response.status, detail);
	}
}
