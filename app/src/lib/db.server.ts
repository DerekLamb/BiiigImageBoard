import { MongoClient } from 'mongodb';
import { env } from '$env/dynamic/private';
import type { EmbeddingDoc } from '$lib/server/models/embeddingModel';
import type { JobDoc } from '$lib/server/models/jobModel';
import type { MaintenanceRunDoc } from '$lib/server/models/maintenanceModel';
import type { MapClusterDoc, MapMetaDoc, MapPointDoc } from '$lib/server/models/mapModel';

const DB_URI = env.DB_URI || 'mongodb://localhost:27017';
const dbName = 'bib';
const client = new MongoClient(DB_URI);

export const db = client.db(dbName);

export const collections = {
	images: 'testimages',
	users: 'users',
	sessions: 'sessions',
	groups: 'groups',
	embeddings: 'embeddings',
	jobs: 'jobs',
	maintenanceRuns: 'maintenanceRuns',
	mapMeta: 'mapMeta',
	mapPoints: 'mapPoints',
	mapClusters: 'mapClusters'
	//config : "config"
};

export const groupCollection = db.collection(collections.groups);
export const imageCollection = db.collection(collections.images);
export const userCollection = db.collection(collections.users);
export const sessionCollection = db.collection(collections.sessions);
export const embeddingsCollection = db.collection<EmbeddingDoc>(collections.embeddings);
export const jobsCollection = db.collection<JobDoc>(collections.jobs);
export const maintenanceRunsCollection = db.collection<MaintenanceRunDoc>(
	collections.maintenanceRuns
);
export const mapMetaCollection = db.collection<MapMetaDoc>(collections.mapMeta);
export const mapPointsCollection = db.collection<MapPointDoc>(collections.mapPoints);
export const mapClustersCollection = db.collection<MapClusterDoc>(collections.mapClusters);

export function start_mongo() {
	console.log('Connecting to MongoDB');

	// setup index
	client.db(dbName).collection(collections.images).createIndex({ uploadDate: 1 });
	client.db(dbName).collection(collections.images).createIndex({ dhash: 1 });
	client.db(dbName).collection(collections.images).createIndex({ tags: 1, uploadDate: -1 });
	// Materialized normalized tags + positive prompts (see $lib/searchTerms.ts and
	// scripts/backfill-search-terms.mjs). This turns tag/prompt search from a full
	// collection regex scan into a multikey index lookup.
	client.db(dbName).collection(collections.images).createIndex({ searchTerms: 1, uploadDate: -1 });
	client.db(dbName).collection(collections.images).createIndex({ group: 1 });

	// embeddings: one vector per (image, model) and a scan index per model
	client
		.db(dbName)
		.collection(collections.embeddings)
		.createIndex({ imageId: 1, modelKey: 1 }, { unique: true });
	client.db(dbName).collection(collections.embeddings).createIndex({ modelKey: 1 });
	client.db(dbName).collection(collections.embeddings).createIndex({ modelKey: 1, updatedAt: -1 });

	// jobs: resume/lock lookups filter by status and (type, modelKey)
	client.db(dbName).collection(collections.jobs).createIndex({ status: 1 });
	client.db(dbName).collection(collections.jobs).createIndex({ type: 1, modelKey: 1, status: 1 });
	// jobs: the lease. At most one pending/running job may exist per
	// (type, modelKey); a terminal job leaves the partial index and frees the
	// key, so a later start succeeds. Two concurrent starters race on this
	// index instead of on the in-process check.
	client
		.db(dbName)
		.collection(collections.jobs)
		.createIndex(
			{ type: 1, modelKey: 1 },
			{
				unique: true,
				partialFilterExpression: { $or: [{ status: 'pending' }, { status: 'running' }] }
			}
		);

	// maintenanceRuns: per-task history and due checks
	client.db(dbName).collection(collections.maintenanceRuns).createIndex({ task: 1, startedAt: -1 });
	client.db(dbName).collection(collections.maintenanceRuns).createIndex({ status: 1 });

	// map: one point per (image, model) and one row per (model, cluster)
	client
		.db(dbName)
		.collection(collections.mapPoints)
		.createIndex({ modelKey: 1, imageId: 1 }, { unique: true });
	client.db(dbName).collection(collections.mapPoints).createIndex({ modelKey: 1 });
	client
		.db(dbName)
		.collection(collections.mapClusters)
		.createIndex({ modelKey: 1, clusterId: 1 }, { unique: true });

	return client.connect();
}
