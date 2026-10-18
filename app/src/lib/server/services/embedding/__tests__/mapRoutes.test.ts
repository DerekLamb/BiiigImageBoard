import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({
	getMeta: vi.fn(),
	getClusters: vi.fn(),
	getPoints: vi.fn(),
	getImagesByIds: vi.fn(),
	startMapJob: vi.fn(),
	MapJobValidationError: class MapJobValidationError extends Error {
		readonly status = 400;
		constructor(message: string) {
			super(message);
			this.name = 'MapJobValidationError';
		}
	},
	MapJobConflictError: class MapJobConflictError extends Error {
		readonly status = 409;
		constructor(message: string) {
			super(message);
			this.name = 'MapJobConflictError';
		}
	}
}));

vi.mock('$lib/auth', () => ({
	isAdmin: (user: { role?: string } | null) => user?.role === 'admin'
}));

vi.mock('$lib/server/models/mapModel', () => ({
	MapModel: {
		getMeta: mocked.getMeta,
		getClusters: mocked.getClusters,
		getPoints: mocked.getPoints
	}
}));

vi.mock('$lib/server/models/imageModel', () => ({
	ImageModel: { getImagesByIds: mocked.getImagesByIds }
}));

vi.mock('$lib/server/services/embedding/mapJob', () => ({
	startMapJob: mocked.startMapJob,
	MapJobValidationError: mocked.MapJobValidationError,
	MapJobConflictError: mocked.MapJobConflictError
}));

import { GET as mapGET } from '../../../../../routes/api/map/+server';
import { GET as clustersGET } from '../../../../../routes/api/map/clusters/+server';
import { GET as metaGET } from '../../../../../routes/api/map/meta/+server';
import { POST as jobsPOST } from '../../../../../routes/api/map/jobs/+server';
import { MapJobValidationError, MapJobConflictError } from '$lib/server/services/embedding/mapJob';

const DEFAULT_MODEL = 'embeddinggemma-2_vis280_d768';
const user = { id: 'user-1' };
const admin = { id: 'admin-1', role: 'admin' };

function getEvent(options: { url: string; user?: unknown }) {
	return {
		url: new URL(options.url),
		locals: { user: options.user }
	} as never as Parameters<typeof mapGET>[0];
}

function postEvent(options: { url: string; body?: unknown; user?: unknown; raw?: string }) {
	return {
		url: new URL(options.url),
		request: new Request(options.url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: options.raw ?? JSON.stringify(options.body ?? {})
		}),
		locals: { user: options.user }
	} as never as Parameters<typeof jobsPOST>[0];
}

const metaDoc = {
	_id: DEFAULT_MODEL,
	modelKey: DEFAULT_MODEL,
	dim: 768,
	fittedAt: '2024-02-01T00:00:00.000Z',
	params: { cluster_dim: 8 },
	pointCount: 1,
	clusterCount: 1,
	noiseCount: 0,
	updatedAt: '2024-02-01T00:00:00.000Z'
};

beforeEach(() => {
	mocked.getMeta.mockReset();
	mocked.getClusters.mockReset();
	mocked.getPoints.mockReset();
	mocked.getImagesByIds.mockReset();
	mocked.startMapJob.mockReset();
});

describe('GET /api/map', () => {
	it('rejects anonymous callers', async () => {
		expect((await mapGET(getEvent({ url: 'http://localhost/api/map' }))).status).toBe(401);
	});

	it('returns meta, clusters and points for the default model', async () => {
		mocked.getMeta.mockResolvedValue(metaDoc);
		mocked.getClusters.mockResolvedValue([
			{
				_id: 'c',
				modelKey: DEFAULT_MODEL,
				clusterId: 0,
				label: 'lighthouse',
				terms: ['lighthouse'],
				size: 1,
				centroid: [0.1],
				coverImageIds: ['img-1'],
				updatedAt: 'x'
			}
		]);
		mocked.getPoints.mockResolvedValue([
			{
				_id: 'p',
				modelKey: DEFAULT_MODEL,
				imageId: 'img-1',
				x: 0.1,
				y: 0.2,
				clusterId: 0,
				density: 0.3,
				isNoise: false,
				updatedAt: 'x'
			}
		]);

		const response = await mapGET(getEvent({ url: 'http://localhost/api/map', user }));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			meta: {
				modelKey: DEFAULT_MODEL,
				dim: 768,
				fittedAt: '2024-02-01T00:00:00.000Z',
				params: { cluster_dim: 8 },
				pointCount: 1,
				clusterCount: 1,
				noiseCount: 0
			},
			clusters: [
				{
					clusterId: 0,
					label: 'lighthouse',
					terms: ['lighthouse'],
					size: 1,
					centroid: [0.1],
					coverImageIds: ['img-1']
				}
			],
			points: [{ imageId: 'img-1', x: 0.1, y: 0.2, clusterId: 0, density: 0.3, isNoise: false }]
		});
	});

	it('returns an empty map before the first refit', async () => {
		mocked.getMeta.mockResolvedValue(null);
		const response = await mapGET(getEvent({ url: 'http://localhost/api/map', user }));
		expect(await response.json()).toEqual({ meta: null, clusters: [], points: [] });
	});

	it('adds per-point overlay metadata for include=meta', async () => {
		mocked.getMeta.mockResolvedValue(metaDoc);
		mocked.getClusters.mockResolvedValue([]);
		mocked.getPoints.mockResolvedValue([
			{
				_id: 'p',
				modelKey: DEFAULT_MODEL,
				imageId: 'img-1',
				x: 0.1,
				y: 0.2,
				clusterId: 0,
				density: 0.3,
				isNoise: false,
				updatedAt: 'x'
			}
		]);
		mocked.getImagesByIds.mockResolvedValue([
			{
				_id: 'img-1',
				uploadDate: '1700000000000',
				thumbnailPath: 'thumb/a.jpg',
				embPrompt: {
					metadata: [
						'Steps: 20',
						'Model: flux1-dev.safetensors',
						'Lora: add_detail (0.8)',
						'LoRA: night'
					]
				}
			}
		]);

		const response = await mapGET(getEvent({ url: 'http://localhost/api/map?include=meta', user }));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			meta: {
				modelKey: DEFAULT_MODEL,
				dim: 768,
				fittedAt: '2024-02-01T00:00:00.000Z',
				params: { cluster_dim: 8 },
				pointCount: 1,
				clusterCount: 1,
				noiseCount: 0
			},
			clusters: [],
			points: [
				{
					imageId: 'img-1',
					x: 0.1,
					y: 0.2,
					clusterId: 0,
					density: 0.3,
					isNoise: false,
					uploadDate: '1700000000000',
					checkpoint: 'flux1-dev.safetensors',
					loras: ['add_detail (0.8)', 'night'],
					thumbnailPath: 'thumb/a.jpg'
				}
			]
		});
		expect(mocked.getImagesByIds).toHaveBeenCalledWith(['img-1']);
	});

	it('serialises missing image metadata as nulls for include=meta', async () => {
		mocked.getMeta.mockResolvedValue(metaDoc);
		mocked.getClusters.mockResolvedValue([]);
		mocked.getPoints.mockResolvedValue([
			{
				_id: 'p',
				modelKey: DEFAULT_MODEL,
				imageId: 'img-gone',
				x: 1,
				y: 2,
				clusterId: -1,
				density: 0,
				isNoise: true,
				updatedAt: 'x'
			}
		]);
		mocked.getImagesByIds.mockResolvedValue([]);

		const body = await (
			await mapGET(getEvent({ url: 'http://localhost/api/map?include=meta', user }))
		).json();
		expect(body.points).toEqual([
			{
				imageId: 'img-gone',
				x: 1,
				y: 2,
				clusterId: -1,
				density: 0,
				isNoise: true,
				uploadDate: null,
				checkpoint: null,
				loras: [],
				thumbnailPath: null
			}
		]);
	});
});

describe('GET /api/map/clusters and /api/map/meta', () => {
	it('lists clusters for the requested model', async () => {
		mocked.getClusters.mockResolvedValue([]);
		const response = await clustersGET(
			getEvent({ url: 'http://localhost/api/map/clusters?modelKey=m', user })
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ clusters: [] });
	});

	it('returns null meta when the model is unfitted', async () => {
		mocked.getMeta.mockResolvedValue(null);
		const response = await metaGET(
			getEvent({ url: 'http://localhost/api/map/meta?modelKey=m', user })
		);
		expect(await response.json()).toEqual({ meta: null });
	});
});

describe('POST /api/map/jobs', () => {
	it('rejects anonymous callers', async () => {
		const response = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', body: { mode: 'refit' } })
		);
		expect(response.status).toBe(401);
	});

	it('rejects non-admin callers', async () => {
		const response = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', body: { mode: 'refit' }, user })
		);
		expect(response.status).toBe(403);
	});

	it('rejects an invalid mode', async () => {
		const response = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', body: { mode: 'nope' }, user: admin })
		);
		expect(response.status).toBe(400);
	});

	it('rejects an invalid JSON body', async () => {
		const response = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', raw: '{not json', user: admin })
		);
		expect(response.status).toBe(400);
	});

	it('starts a job and returns the id', async () => {
		mocked.startMapJob.mockResolvedValue({ jobId: 'job-1', completed: Promise.resolve({}) });
		const response = await jobsPOST(
			postEvent({
				url: 'http://localhost/api/map/jobs',
				body: { modelKey: DEFAULT_MODEL, mode: 'refit', params: { cluster_dim: 4 } },
				user: admin
			})
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ jobId: 'job-1' });
		expect(mocked.startMapJob).toHaveBeenCalledWith({
			modelKey: DEFAULT_MODEL,
			mode: 'refit',
			params: { cluster_dim: 4 }
		});
	});

	it('maps validation and conflict errors', async () => {
		mocked.startMapJob.mockRejectedValueOnce(new MapJobValidationError('bad'));
		const invalid = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', body: { mode: 'refit' }, user: admin })
		);
		expect(invalid.status).toBe(400);

		mocked.startMapJob.mockRejectedValueOnce(new MapJobConflictError('no map'));
		const conflict = await jobsPOST(
			postEvent({ url: 'http://localhost/api/map/jobs', body: { mode: 'place' }, user: admin })
		);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({ error: 'no map' });
	});
});
