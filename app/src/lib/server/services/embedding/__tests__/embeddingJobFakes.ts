import { ObjectId } from 'mongodb';
import type { EmbeddingDoc, EmbeddingStore } from '$lib/server/models/embeddingModel';
import type { JobDoc, JobStore } from '$lib/server/models/jobModel';
import type { EmbeddingFileReader, EmbeddingImageRef, EmbeddingImageSource } from '../embeddingJob';
import type { EmbeddingModel, EmbeddingModelDescriptor } from '../types';

const PREFIX = {
	search: 'task: search result | query: ',
	clustering: 'task: clustering | query: ',
	similarity: 'task: sentence similarity | query: ',
	document: 'title: none | text: '
} as const;

export interface FakeEmbeddingModel extends EmbeddingModel {
	/** image ids passed to each embedImages call, in call order */
	calls: string[][];
}

export function createFakeEmbeddingModel(
	dim = 4,
	options: { gate?: () => Promise<void>; fail?: boolean } = {}
): FakeEmbeddingModel {
	const descriptor: EmbeddingModelDescriptor = {
		modelKey: `embeddinggemma-2_vis16_d${dim}`,
		dim,
		visionTokens: 16,
		serviceUrl: 'http://fake',
		prefix: { ...PREFIX }
	};
	const calls: string[][] = [];

	return {
		descriptor,
		calls,
		async embedImages(images) {
			calls.push(images.map((image) => image.id));
			if (options.gate) await options.gate();
			if (options.fail) throw new Error('embedding service unavailable');
			return images.map((_image, index) => {
				const vector = new Float32Array(dim);
				for (let i = 0; i < dim; i += 1) {
					vector[i] = ((index + i) % 5) - 2;
				}
				return vector;
			});
		},
		async embedTexts(texts) {
			return texts.map(() => new Float32Array(dim));
		}
	};
}

export interface FakeImageSource extends EmbeddingImageSource {
	refs: EmbeddingImageRef[];
}

export function createFakeImageSource(refs: EmbeddingImageRef[]): FakeImageSource {
	return {
		refs,
		async listImages(afterId, limit) {
			const start = afterId ? refs.findIndex((ref) => ref._id === afterId) + 1 : 0;
			return refs.slice(start, start + limit);
		},
		async countImages() {
			return refs.length;
		}
	};
}

export interface FakeFile {
	mtimeMs: number;
	size: number;
	data: Buffer;
}

export function createFakeFileReader(
	files: Map<string, FakeFile>,
	failures: { read?: Set<string>; stat?: Set<string> } = {}
): EmbeddingFileReader {
	return {
		async read(path) {
			if (failures.read?.has(path)) throw new Error(`read failed: ${path}`);
			const entry = files.get(path);
			if (!entry) throw new Error(`missing file: ${path}`);
			return entry.data;
		},
		async stat(path) {
			if (failures.stat?.has(path)) throw new Error(`stat failed: ${path}`);
			const entry = files.get(path);
			if (!entry) throw new Error(`missing file: ${path}`);
			return { mtimeMs: entry.mtimeMs, size: entry.size };
		}
	};
}

export function createMemoryJobStore(): JobStore & { docs: Map<string, JobDoc> } {
	const docs = new Map<string, JobDoc>();
	return {
		docs,
		async createJob(input) {
			const now = new Date().toISOString();
			const doc: JobDoc = {
				_id: new ObjectId(),
				type: input.type,
				modelKey: input.modelKey,
				status: 'pending',
				cursor: 0,
				processed: 0,
				total: 0,
				failed: 0,
				params: input.params,
				stats: {},
				createdAt: now,
				updatedAt: now
			};
			docs.set(doc._id.toString(), doc);
			return doc;
		},
		async getJob(id) {
			return docs.get(id) ?? null;
		},
		async updateJob(id, updates) {
			const doc = docs.get(id);
			if (!doc) return null;
			const merged: JobDoc = {
				...doc,
				...updates,
				_id: doc._id,
				updatedAt: new Date().toISOString()
			};
			docs.set(id, merged);
			return merged;
		},
		async listJobs(filter = {}) {
			let out = [...docs.values()];
			if (filter.type) out = out.filter((doc) => doc.type === filter.type);
			if (filter.modelKey) out = out.filter((doc) => doc.modelKey === filter.modelKey);
			if (filter.status) out = out.filter((doc) => doc.status === filter.status);
			return out.slice(0, filter.limit ?? 50);
		},
		async findResumable() {
			return [...docs.values()].filter((doc) => doc.status === 'running');
		},
		async claimJob(id) {
			const doc = docs.get(id);
			if (!doc) return null;
			if (doc.status !== 'pending' && doc.status !== 'running') return null;
			const merged: JobDoc = { ...doc, status: 'running', updatedAt: new Date().toISOString() };
			docs.set(id, merged);
			return merged;
		},
		async finishJob(id, updates) {
			const doc = docs.get(id);
			if (!doc) return null;
			// Mirror the DB lease guard: a terminal write never overwrites a cancel.
			if (updates.status !== 'cancelled' && doc.status === 'cancelled') {
				return doc;
			}
			const merged: JobDoc = {
				...doc,
				...updates,
				_id: doc._id,
				updatedAt: new Date().toISOString()
			};
			docs.set(id, merged);
			return merged;
		}
	};
}

export function createMemoryEmbeddingStore(): EmbeddingStore & { docs: Map<string, EmbeddingDoc> } {
	const docs = new Map<string, EmbeddingDoc>();
	const key = (imageId: string, modelKey: string) => `${imageId}|${modelKey}`;
	return {
		docs,
		async upsertMany(records) {
			for (const record of records) {
				docs.set(key(record.imageId, record.modelKey), { _id: new ObjectId(), ...record });
			}
			return { upserted: records.length, modified: 0 };
		},
		async getByImageId(imageId, modelKey) {
			return docs.get(key(imageId, modelKey)) ?? null;
		},
		async getAllForModel(modelKey) {
			return [...docs.values()].filter((doc) => doc.modelKey === modelKey);
		},
		async countForModel(modelKey) {
			return [...docs.values()].filter((doc) => doc.modelKey === modelKey).length;
		},
		async getIndexVersion(modelKey) {
			let count = 0;
			let latestUpdatedAt: string | null = null;
			for (const doc of docs.values()) {
				if (doc.modelKey !== modelKey) continue;
				count += 1;
				if (latestUpdatedAt === null || doc.updatedAt > latestUpdatedAt) {
					latestUpdatedAt = doc.updatedAt;
				}
			}
			return { count, latestUpdatedAt };
		},
		async deleteForImage(imageId) {
			let deleted = 0;
			for (const [id, doc] of docs) {
				if (doc.imageId === imageId) {
					docs.delete(id);
					deleted += 1;
				}
			}
			return deleted;
		},
		async deleteForModel(modelKey) {
			let deleted = 0;
			for (const [id, doc] of docs) {
				if (doc.modelKey === modelKey) {
					docs.delete(id);
					deleted += 1;
				}
			}
			return deleted;
		}
	};
}
