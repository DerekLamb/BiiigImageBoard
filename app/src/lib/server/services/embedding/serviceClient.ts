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

export interface EmbeddingServiceClientOptions {
	baseUrl?: string;
	token?: string;
	timeoutMs?: number;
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
	private readonly baseUrl: string;
	private readonly token: string;
	private readonly timeoutMs: number;

	constructor(options: EmbeddingServiceClientOptions = {}) {
		this.baseUrl = (options.baseUrl || DEFAULT_EMBEDDING_SERVICE_URL).replace(/\/+$/, '');
		this.token = options.token || process.env.EMBEDDING_INTERNAL_TOKEN || '';
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	async health(): Promise<HealthResponse> {
		return this.request<HealthResponse>('/health', { method: 'GET' });
	}

	async embedTexts(
		modelKey: string,
		texts: string[],
		task: EmbeddingTask
	): Promise<EmbeddingServiceVectorResponse> {
		return this.request<EmbeddingServiceVectorResponse>('/embed/texts', {
			method: 'POST',
			body: JSON.stringify({ model_key: modelKey, task, texts })
		});
	}

	async embedImages(
		modelKey: string,
		images: { id: string; data: Buffer }[]
	): Promise<EmbeddingServiceVectorResponse> {
		return this.request<EmbeddingServiceVectorResponse>('/embed/images', {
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
		return this.request<MapFitResponse>('/map/fit', {
			method: 'POST',
			body: JSON.stringify(body)
		});
	}

	private async request<T>(path: string, init: RequestInit): Promise<T> {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await fetch(`${this.baseUrl}${path}`, {
				...init,
				signal: controller.signal,
				headers: {
					'Content-Type': 'application/json',
					'X-Internal-Token': this.token,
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
