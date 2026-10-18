import { Binary, ObjectId, type Collection } from 'mongodb';
import { embeddingsCollection } from '$lib/db.server';

/**
 * One embedding vector for one image under one model.
 * `vector` is float16 little-endian, length `dim * 2` bytes (see encodeFp16).
 */
export interface EmbeddingDoc {
	_id: ObjectId;
	imageId: string;
	modelKey: string;
	dim: number;
	vector: Binary;
	sourceMtimeMs: number;
	sourceSize: number;
	sourceHash?: string;
	updatedAt: string;
}

export interface EmbeddingUpsert {
	imageId: string;
	modelKey: string;
	dim: number;
	vector: Binary;
	sourceMtimeMs: number;
	sourceSize: number;
	sourceHash?: string;
	updatedAt: string;
}

export interface EmbeddingUpsertResult {
	upserted: number;
	modified: number;
}

/**
 * Cheap fingerprint of a model's stored rows, used to invalidate the in-memory
 * vector index without re-reading every vector. `latestUpdatedAt` is null when
 * the model has no rows.
 */
export interface EmbeddingIndexVersion {
	count: number;
	latestUpdatedAt: string | null;
}

/**
 * Factory so callers (tests) can bind their own Mongo collection. Node remains
 * the sole writer for the embeddings collection.
 */
export function createEmbeddingModel(collection: Collection<EmbeddingDoc>) {
	return {
		async upsertMany(records: EmbeddingUpsert[]): Promise<EmbeddingUpsertResult> {
			if (records.length === 0) {
				return { upserted: 0, modified: 0 };
			}

			const operations = records.map((record) => {
				const set: Partial<EmbeddingDoc> = {
					dim: record.dim,
					vector: record.vector,
					sourceMtimeMs: record.sourceMtimeMs,
					sourceSize: record.sourceSize,
					updatedAt: record.updatedAt
				};
				if (record.sourceHash !== undefined) {
					set.sourceHash = record.sourceHash;
				}

				return {
					updateOne: {
						filter: { imageId: record.imageId, modelKey: record.modelKey },
						update: {
							$set: set,
							$setOnInsert: { _id: new ObjectId() }
						},
						upsert: true
					}
				};
			});

			const result = await collection.bulkWrite(operations);
			return { upserted: result.upsertedCount, modified: result.modifiedCount };
		},

		async getByImageId(imageId: string, modelKey: string): Promise<EmbeddingDoc | null> {
			return collection.findOne({ imageId, modelKey });
		},

		async getAllForModel(modelKey: string): Promise<EmbeddingDoc[]> {
			return collection.find({ modelKey }).toArray();
		},

		async countForModel(modelKey: string): Promise<number> {
			return collection.countDocuments({ modelKey });
		},

		async getIndexVersion(modelKey: string): Promise<EmbeddingIndexVersion> {
			const count = await collection.countDocuments({ modelKey });
			const latest = await collection
				.find({ modelKey })
				.sort({ updatedAt: -1 })
				.limit(1)
				.project<Pick<EmbeddingDoc, 'updatedAt'>>({ updatedAt: 1 })
				.toArray();
			return { count, latestUpdatedAt: latest[0]?.updatedAt ?? null };
		},

		async deleteForImage(imageId: string): Promise<number> {
			const result = await collection.deleteMany({ imageId });
			return result.deletedCount;
		},

		async deleteForModel(modelKey: string): Promise<number> {
			const result = await collection.deleteMany({ modelKey });
			return result.deletedCount;
		}
	};
}

export type EmbeddingStore = ReturnType<typeof createEmbeddingModel>;

export const EmbeddingModel = createEmbeddingModel(embeddingsCollection);
