import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EmbeddingServiceClient } from '../serviceClient';

describe('EmbeddingServiceClient', () => {
	beforeEach(() => {
		process.env.EMBEDDING_INTERNAL_TOKEN = 'test-token';
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		delete process.env.EMBEDDING_EMBED_URL;
		delete process.env.EMBEDDING_MAP_URL;
		delete process.env.EMBEDDING_EMBED_TOKEN;
		delete process.env.EMBEDDING_MAP_TOKEN;
	});

	it('sends auth and base64 image payloads', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					model_key: 'embeddinggemma-2_vis16_d4',
					dim: 4,
					count: 1,
					vectors_fp16_b64: ['AAAAAA==']
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			)
		);
		vi.stubGlobal('fetch', fetchMock);

		const client = new EmbeddingServiceClient({ baseUrl: 'http://embedding-service:8000' });
		await client.embedImages('embeddinggemma-2_vis16_d4', [
			{ id: 'image-1', data: Buffer.from([1, 2, 3]) }
		]);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, request] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('http://embedding-service:8000/embed/images');
		expect(request.headers).toMatchObject({
			'Content-Type': 'application/json',
			'X-Internal-Token': 'test-token'
		});
		expect(JSON.parse(String(request.body))).toEqual({
			model_key: 'embeddinggemma-2_vis16_d4',
			images: [{ id: 'image-1', data_b64: 'AQID' }]
		});
	});

	it('routes embed and map calls to separate capability URLs and tokens', async () => {
		process.env.EMBEDDING_EMBED_URL = 'https://gpu-embed.example.test';
		process.env.EMBEDDING_MAP_URL = 'http://embedding-service:8000';
		process.env.EMBEDDING_EMBED_TOKEN = 'embed-token';
		process.env.EMBEDDING_MAP_TOKEN = 'map-token';

		const fetchMock = vi.fn().mockImplementation(
			async () =>
				new Response(
					JSON.stringify({
						model_key: 'embeddinggemma-2_vis16_d4',
						dim: 4,
						count: 0,
						vectors_fp16_b64: []
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
		);
		vi.stubGlobal('fetch', fetchMock);

		const client = new EmbeddingServiceClient();
		await client.embedTexts('embeddinggemma-2_vis16_d4', ['hi'], 'search');
		await client.mapFit({ modelKey: 'embeddinggemma-2_vis16_d4', mode: 'refit' });

		expect(fetchMock).toHaveBeenCalledTimes(2);
		const [embedUrl, embedRequest] = fetchMock.mock.calls[0] as [string, RequestInit];
		const [mapUrl, mapRequest] = fetchMock.mock.calls[1] as [string, RequestInit];
		expect(embedUrl).toBe('https://gpu-embed.example.test/embed/texts');
		expect(embedRequest.headers).toMatchObject({ 'X-Internal-Token': 'embed-token' });
		expect(mapUrl).toBe('http://embedding-service:8000/map/fit');
		expect(mapRequest.headers).toMatchObject({ 'X-Internal-Token': 'map-token' });
	});

	it('maps service errors from detail payloads', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ detail: 'Unauthorized' }), {
					status: 401,
					headers: { 'Content-Type': 'application/json' }
				})
			)
		);

		const client = new EmbeddingServiceClient({ baseUrl: 'http://embedding-service:8000' });
		await expect(client.health()).rejects.toMatchObject({
			name: 'EmbeddingServiceError',
			status: 401,
			message: 'Unauthorized'
		});
	});
});
