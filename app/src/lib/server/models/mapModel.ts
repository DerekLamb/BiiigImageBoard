import { ObjectId, type Collection } from 'mongodb';
import { mapClustersCollection, mapMetaCollection, mapPointsCollection } from '$lib/db.server';

/**
 * Per-model 2D map storage. Node is the sole writer of these collections; the
 * Python sidecar only reads the embeddings/images collections to compute a fit.
 */
export interface MapMetaDoc {
	/** `_id` is the `modelKey`, so each model has exactly one meta row. */
	_id: string;
	modelKey: string;
	dim: number;
	fittedAt: string;
	params: Record<string, unknown>;
	pointCount: number;
	clusterCount: number;
	noiseCount: number;
	updatedAt: string;
}

export interface MapPointDoc {
	_id: ObjectId;
	modelKey: string;
	imageId: string;
	x: number;
	y: number;
	clusterId: number;
	density: number;
	isNoise: boolean;
	updatedAt: string;
}

export interface MapClusterDoc {
	_id: ObjectId;
	modelKey: string;
	clusterId: number;
	label: string;
	terms: string[];
	size: number;
	centroid: number[];
	coverImageIds: string[];
	updatedAt: string;
}

export type MapPointInput = Omit<MapPointDoc, '_id'>;
export type MapClusterInput = Omit<MapClusterDoc, '_id'>;

export interface MapMetaInput {
	modelKey: string;
	dim: number;
	fittedAt: string;
	params: Record<string, unknown>;
	pointCount: number;
	clusterCount: number;
	noiseCount: number;
}

export interface MapSnapshot {
	meta: MapMetaInput;
	points: MapPointInput[];
	clusters: MapClusterInput[];
}

/**
 * Factory so callers (tests) can bind their own Mongo collections.
 */
export function createMapModel(collections: {
	meta: Collection<MapMetaDoc>;
	points: Collection<MapPointDoc>;
	clusters: Collection<MapClusterDoc>;
}) {
	return {
		async getMeta(modelKey: string): Promise<MapMetaDoc | null> {
			return collections.meta.findOne({ _id: modelKey });
		},

		async getPoints(modelKey: string): Promise<MapPointDoc[]> {
			return collections.points.find({ modelKey }).toArray();
		},

		async getClusters(modelKey: string): Promise<MapClusterDoc[]> {
			return collections.clusters.find({ modelKey }).sort({ clusterId: 1 }).toArray();
		},

		async countPoints(modelKey: string): Promise<number> {
			return collections.points.countDocuments({ modelKey });
		},

		/** Refit: replace every point, cluster and meta row for the model. */
		async replaceForModel(modelKey: string, snapshot: MapSnapshot): Promise<void> {
			// Drop the meta first so a reader that arrives mid-swap sees the empty
			// map (`{ meta: null, ... }`), never a half-replaced one. The meta is
			// written back last; if a point/cluster write fails, the model is left
			// without meta (empty) and a re-run repairs it.
			await collections.meta.deleteOne({ _id: modelKey });
			await collections.points.deleteMany({ modelKey });
			await collections.clusters.deleteMany({ modelKey });

			if (snapshot.points.length > 0) {
				await collections.points.insertMany(
					snapshot.points.map((point) => ({ _id: new ObjectId(), ...point }))
				);
			}
			if (snapshot.clusters.length > 0) {
				await collections.clusters.insertMany(
					snapshot.clusters.map((cluster) => ({ _id: new ObjectId(), ...cluster }))
				);
			}
			await this.upsertMeta(snapshot.meta);
		},

		/** Place: upsert the newly placed points, keyed by (modelKey, imageId). */
		async upsertPoints(points: MapPointInput[]): Promise<void> {
			if (points.length === 0) return;
			await collections.points.bulkWrite(
				points.map((point) => {
					const { modelKey, imageId, ...fields } = point;
					return {
						updateOne: {
							filter: { modelKey, imageId },
							update: {
								$set: fields,
								$setOnInsert: { _id: new ObjectId(), modelKey, imageId }
							},
							upsert: true
						}
					};
				})
			);
		},

		/** Points for a single image across every model map. */
		async getPointsForImage(imageId: string): Promise<MapPointDoc[]> {
			return collections.points.find({ imageId }).toArray();
		},

		/**
		 * Remove one image's point from every model map and refresh that model's
		 * cluster sizes and meta counts. Used when an image is deleted; map rows for
		 * a dead image would otherwise render as ghost points forever.
		 */
		async removePointsForImage(imageId: string): Promise<{ deleted: number; modelKeys: string[] }> {
			const points = await collections.points.find({ imageId }).toArray();
			if (points.length === 0) return { deleted: 0, modelKeys: [] };

			const modelKeys = [...new Set(points.map((point) => point.modelKey))];
			await collections.points.deleteMany({ imageId });
			for (const modelKey of modelKeys) {
				await this.recomputeCounts(modelKey);
			}
			return { deleted: points.length, modelKeys };
		},

		/** Recompute cluster sizes, cluster count, point count and noise from stored points. */
		async recomputeCounts(modelKey: string): Promise<void> {
			const allPoints = await collections.points.find({ modelKey }).toArray();
			const sizeByCluster = new Map<number, number>();
			for (const point of allPoints) {
				sizeByCluster.set(point.clusterId, (sizeByCluster.get(point.clusterId) ?? 0) + 1);
			}

			const clusters = await collections.clusters.find({ modelKey }).toArray();
			for (const cluster of clusters) {
				const size = sizeByCluster.get(cluster.clusterId) ?? 0;
				if (size === 0 && cluster.clusterId !== -1) {
					await collections.clusters.deleteOne({ modelKey, clusterId: cluster.clusterId });
					continue;
				}
				if (cluster.size !== size) {
					await collections.clusters.updateOne(
						{ modelKey, clusterId: cluster.clusterId },
						{ $set: { size, updatedAt: new Date().toISOString() } }
					);
				}
			}

			const meta = await collections.meta.findOne({ _id: modelKey });
			if (!meta) return;
			const noiseCount = sizeByCluster.get(-1) ?? 0;
			const clusterCount = [...sizeByCluster.keys()].filter((id) => id !== -1).length;
			await this.upsertMeta({
				modelKey,
				dim: meta.dim,
				fittedAt: meta.fittedAt,
				params: meta.params,
				pointCount: allPoints.length,
				clusterCount,
				noiseCount
			});
		},

		/** Place: upsert cluster rows (size already carries the accumulated total). */
		async upsertClusters(clusters: MapClusterInput[]): Promise<void> {
			if (clusters.length === 0) return;
			await collections.clusters.bulkWrite(
				clusters.map((cluster) => {
					const { modelKey, clusterId, ...fields } = cluster;
					return {
						updateOne: {
							filter: { modelKey, clusterId },
							update: {
								$set: fields,
								$setOnInsert: { _id: new ObjectId(), modelKey, clusterId }
							},
							upsert: true
						}
					};
				})
			);
		},

		async upsertMeta(meta: MapMetaInput): Promise<void> {
			// The filter's _id equality seeds `_id` on insert, so the replacement
			// document itself stays typed without `_id`.
			await collections.meta.updateOne(
				{ _id: meta.modelKey },
				{ $set: { ...meta, updatedAt: new Date().toISOString() } },
				{ upsert: true }
			);
		}
	};
}

export type MapStore = ReturnType<typeof createMapModel>;

export const MapModel = createMapModel({
	meta: mapMetaCollection,
	points: mapPointsCollection,
	clusters: mapClustersCollection
});
