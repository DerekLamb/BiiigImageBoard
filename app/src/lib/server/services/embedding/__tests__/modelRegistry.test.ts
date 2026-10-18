import { beforeEach, describe, expect, it, vi } from 'vitest';

describe('modelRegistry', () => {
	beforeEach(() => {
		vi.resetModules();
		delete process.env.EMBEDDING_DEFAULT_MODEL;
		delete process.env.EMBEDDING_SERVICE_URL;
	});

	it('resolves the descriptor for a key in the table', async () => {
		const { getEmbeddingModelDescriptor } = await import('../modelRegistry');
		const descriptor = getEmbeddingModelDescriptor('embeddinggemma-2_vis280_d768');

		expect(descriptor).toMatchObject({
			modelKey: 'embeddinggemma-2_vis280_d768',
			visionTokens: 280,
			dim: 768,
			serviceUrl: 'http://127.0.0.1:8001'
		});
	});

	it('rejects a regex-shaped key that is not in the table', async () => {
		const { getEmbeddingModelDescriptor } = await import('../modelRegistry');
		// The sidecar is not configured for this key, so Node must not pretend it is.
		expect(() => getEmbeddingModelDescriptor('embeddinggemma-2_vis16_d4')).toThrow(
			/Unknown model key/
		);
	});

	it('lists exactly the descriptor table', async () => {
		const { listEmbeddingModels } = await import('../modelRegistry');
		expect(listEmbeddingModels().map((model) => model.modelKey)).toEqual([
			'embeddinggemma-2_vis280_d768'
		]);
	});

	it('defaults to the table default and honors the service url env', async () => {
		process.env.EMBEDDING_SERVICE_URL = 'http://embedding-service:8000';
		const { DEFAULT_MODEL_KEY, getEmbeddingModelDescriptor } = await import('../modelRegistry');

		expect(DEFAULT_MODEL_KEY).toBe('embeddinggemma-2_vis280_d768');
		expect(getEmbeddingModelDescriptor().serviceUrl).toBe('http://embedding-service:8000');
	});

	it('fails fast when EMBEDDING_DEFAULT_MODEL is not in the table', async () => {
		process.env.EMBEDDING_DEFAULT_MODEL = 'embeddinggemma-2_vis16_d4';
		await expect(import('../modelRegistry')).rejects.toThrow(/is not a known model key/);
	});
});
