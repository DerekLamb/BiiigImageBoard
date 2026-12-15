import { ObjectId } from 'mongodb';
import type {
	MapClusterDoc,
	MapClusterInput,
	MapMetaDoc,
	MapMetaInput,
	MapPointDoc,
	MapPointInput,
	MapSnapshot,
	MapStore
} from '$lib/server/models/mapModel';
import type { MapFitClient } from '../mapJob';
import type { MapFitRequest, MapFitResponse } from '../types';

export interface MemoryMapStore extends MapStore {
	metas: Map<string, MapMetaDoc>;
	points: Map<string, MapPointDoc[]>;
	clusters: Map<string, MapClusterDoc[]>;
}

export function createMemoryMapStore(): MemoryMapStore {
	const metas = new Map<string, MapMetaDoc>();
	const points = new Map<string, MapPointDoc[]>();
	const clusters = new Map<string, MapClusterDoc[]>();

	function storeMeta(input: MapMetaInput): MapMetaDoc {
		const document: MapMetaDoc = {
			_id: input.modelKey,
			...input,
			updatedAt: new Date().toISOString()
		};
		metas.set(input.modelKey, document);
		return document;
	}

	async function recomputeCounts(modelKey: string): Promise<void> {
		const modelPoints = points.get(modelKey) ?? [];
		const sizeByCluster = new Map<number, number>();
		for (const point of modelPoints) {
			sizeByCluster.set(point.clusterId, (sizeByCluster.get(point.clusterId) ?? 0) + 1);
		}
		const modelClusters = clusters.get(modelKey) ?? [];
		const kept = [];
		for (const cluster of modelClusters) {
			const size = sizeByCluster.get(cluster.clusterId) ?? 0;
			if (size === 0 && cluster.clusterId !== -1) continue;
			kept.push({ ...cluster, size });
		}
		clusters.set(modelKey, kept);
		const meta = metas.get(modelKey);
		if (meta) {
			storeMeta({
				modelKey,
				dim: meta.dim,
				fittedAt: meta.fittedAt,
				params: meta.params,
				pointCount: modelPoints.length,
				clusterCount: [...sizeByCluster.keys()].filter((id) => id !== -1).length,
				noiseCount: sizeByCluster.get(-1) ?? 0
			});
		}
	}

	return {
		metas,
		points,
		clusters,
		async getMeta(modelKey) {
			return metas.get(modelKey) ?? null;
		},
		async getPoints(modelKey) {
			return [...(points.get(modelKey) ?? [])];
		},
		async getClusters(modelKey) {
			return [...(clusters.get(modelKey) ?? [])].sort(
				(left, right) => left.clusterId - right.clusterId
			);
		},
		async countPoints(modelKey) {
			return (points.get(modelKey) ?? []).length;
		},
		async replaceForModel(modelKey, snapshot: MapSnapshot) {
			points.set(
				modelKey,
				snapshot.points.map((point) => ({ _id: new ObjectId(), ...point }))
			);
			clusters.set(
				modelKey,
				snapshot.clusters.map((cluster) => ({ _id: new ObjectId(), ...cluster }))
			);
			storeMeta(snapshot.meta);
		},
		async upsertPoints(inputs: MapPointInput[]) {
			for (const input of inputs) {
				const list = points.get(input.modelKey) ?? [];
				const index = list.findIndex((point) => point.imageId === input.imageId);
				if (index >= 0) list[index] = { ...list[index], ...input };
				else list.push({ _id: new ObjectId(), ...input });
				points.set(input.modelKey, list);
			}
		},
		async upsertClusters(inputs: MapClusterInput[]) {
			for (const input of inputs) {
				const list = clusters.get(input.modelKey) ?? [];
				const index = list.findIndex((cluster) => cluster.clusterId === input.clusterId);
				if (index >= 0) list[index] = { ...list[index], ...input };
				else list.push({ _id: new ObjectId(), ...input });
				clusters.set(input.modelKey, list);
			}
		},
		async upsertMeta(input: MapMetaInput) {
			storeMeta(input);
		},
		async getPointsForImage(imageId) {
			const result: MapPointDoc[] = [];
			for (const list of points.values()) {
				for (const point of list) if (point.imageId === imageId) result.push(point);
			}
			return result;
		},
		async recomputeCounts(modelKey) {
			await recomputeCounts(modelKey);
		},
		async removePointsForImage(imageId) {
			const modelKeys: string[] = [];
			let deleted = 0;
			for (const [modelKey, list] of points) {
				const next = list.filter((point) => point.imageId !== imageId);
				if (next.length === list.length) continue;
				deleted += list.length - next.length;
				points.set(modelKey, next);
				modelKeys.push(modelKey);
			}
			for (const modelKey of modelKeys) await recomputeCounts(modelKey);
			return { deleted, modelKeys };
		}
	};
}

export interface FakeMapClient extends MapFitClient {
	calls: MapFitRequest[];
}

export function createFakeMapClient(
	handler: (input: MapFitRequest) => MapFitResponse | Promise<MapFitResponse>
): FakeMapClient {
	const calls: MapFitRequest[] = [];
	return {
		calls,
		async mapFit(input) {
			calls.push(input);
			return handler(input);
		}
	};
}
