import { decodeFp16 } from './fp16';
import { EmbeddingServiceClient } from './serviceClient';
import type { EmbeddingModel, EmbeddingModelDescriptor, EmbeddingTask } from './types';
import { assertFinite } from './vectors';

export class RemoteEmbeddingModel implements EmbeddingModel {
	readonly descriptor: EmbeddingModelDescriptor;
	private readonly client: EmbeddingServiceClient;

	constructor(descriptor: EmbeddingModelDescriptor, client?: EmbeddingServiceClient) {
		this.descriptor = descriptor;
		this.client = client || new EmbeddingServiceClient({ baseUrl: descriptor.serviceUrl });
	}

	async embedImages(images: { id: string; data: Buffer }[]): Promise<Float32Array[]> {
		const response = await this.client.embedImages(this.descriptor.modelKey, images);
		return this.decodeResponse(response);
	}

	async embedTexts(texts: string[], task: EmbeddingTask): Promise<Float32Array[]> {
		const response = await this.client.embedTexts(this.descriptor.modelKey, texts, task);
		return this.decodeResponse(response);
	}

	private decodeResponse(response: {
		model_key: string;
		dim: number;
		count: number;
		vectors_fp16_b64: string[];
	}): Float32Array[] {
		if (response.model_key !== this.descriptor.modelKey) {
			throw new Error(
				`Embedding service returned model_key ${response.model_key}, expected ${this.descriptor.modelKey}`
			);
		}
		if (response.dim !== this.descriptor.dim) {
			throw new Error(
				`Embedding service returned dim ${response.dim}, expected ${this.descriptor.dim}`
			);
		}
		if (response.count !== response.vectors_fp16_b64.length) {
			throw new Error(
				`Embedding service returned count ${response.count} but ${response.vectors_fp16_b64.length} vectors`
			);
		}

		return response.vectors_fp16_b64.map((payload) => {
			const vector = decodeFp16(Buffer.from(payload, 'base64'));
			if (vector.length !== this.descriptor.dim) {
				throw new Error(
					`Embedding service returned vector length ${vector.length}, expected ${this.descriptor.dim}`
				);
			}
			assertFinite(vector);
			return vector;
		});
	}
}
