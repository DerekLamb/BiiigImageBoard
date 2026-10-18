import { describe, expect, it } from 'vitest';

import { encodeFp16 } from '../fp16';
import { RemoteEmbeddingModel } from '../remoteEmbeddingModel';
import type { EmbeddingModelDescriptor } from '../types';

const descriptor: EmbeddingModelDescriptor = {
	modelKey: 'embeddinggemma-2_vis16_d4',
	dim: 4,
	visionTokens: 16,
	serviceUrl: 'http://embedding-service:8000',
	prefix: {
		search: 'search',
		clustering: 'clustering',
		similarity: 'similarity',
		document: 'document'
	}
};

describe('RemoteEmbeddingModel', () => {
	it('decodes fp16 response vectors in input order', async () => {
		const first = encodeFp16(new Float32Array([1, 0, 0, 0])).toString('base64');
		const second = encodeFp16(new Float32Array([0, 1, 0, 0])).toString('base64');
		const model = new RemoteEmbeddingModel(descriptor, {
			embedImages: async () => ({
				model_key: descriptor.modelKey,
				dim: descriptor.dim,
				count: 2,
				vectors_fp16_b64: [first, second]
			}),
			embedTexts: async () => ({
				model_key: descriptor.modelKey,
				dim: descriptor.dim,
				count: 0,
				vectors_fp16_b64: []
			})
		} as any);

		const vectors = await model.embedImages([
			{ id: 'image-1', data: Buffer.from([1]) },
			{ id: 'image-2', data: Buffer.from([2]) }
		]);

		expect(Array.from(vectors[0] ?? [])).toEqual([1, 0, 0, 0]);
		expect(Array.from(vectors[1] ?? [])).toEqual([0, 1, 0, 0]);
	});
});
