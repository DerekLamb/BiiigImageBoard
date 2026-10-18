import { ObjectId, type Collection, type Filter } from 'mongodb';
import { jobsCollection } from '$lib/db.server';

export type JobType = 'embedding' | 'map';
export type JobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface JobDoc {
	_id: ObjectId;
	type: JobType;
	modelKey: string;
	status: JobStatus;
	cursor: number;
	cursorId?: string;
	processed: number;
	total: number;
	failed: number;
	error?: string;
	params?: Record<string, unknown>;
	stats?: Record<string, unknown>;
	createdAt: string;
	updatedAt: string;
	startedAt?: string;
	completedAt?: string;
}

export interface CreateJobInput {
	type: JobType;
	modelKey: string;
	params?: Record<string, unknown>;
}

export interface JobListFilter {
	type?: JobType;
	modelKey?: string;
	status?: JobStatus;
	limit?: number;
}

const DEFAULT_JOB_LIST_LIMIT = 50;

/**
 * True when a write violated the jobs lease - the unique partial index on
 * `{ type, modelKey }` for pending/running jobs. The driver surfaces this as
 * `code: 11000` (`E11000`); callers convert it into their Conflict error.
 */
export function isDuplicateKeyError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	if ((error as { code?: unknown }).code === 11000) return true;
	const message = error instanceof Error ? error.message : '';
	return message.includes('E11000');
}

function toObjectId(id: string): ObjectId | null {
	try {
		return new ObjectId(id);
	} catch {
		return null;
	}
}

/**
 * Factory so callers (tests) can bind their own Mongo collection.
 */
export function createJobModel(collection: Collection<JobDoc>) {
	return {
		async createJob(input: CreateJobInput): Promise<JobDoc> {
			const now = new Date().toISOString();
			const document: JobDoc = {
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
			await collection.insertOne(document);
			return document;
		},

		async getJob(id: string): Promise<JobDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			return collection.findOne({ _id: objectId });
		},

		async updateJob(id: string, updates: Partial<JobDoc>): Promise<JobDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			const { _id: _ignored, ...rest } = updates;
			return collection.findOneAndUpdate(
				{ _id: objectId },
				{ $set: { ...rest, updatedAt: new Date().toISOString() } },
				{ returnDocument: 'after' }
			);
		},

		async listJobs(filter: JobListFilter = {}): Promise<JobDoc[]> {
			const query: Record<string, unknown> = {};
			if (filter.type) query.type = filter.type;
			if (filter.modelKey) query.modelKey = filter.modelKey;
			if (filter.status) query.status = filter.status;

			return collection
				.find(query)
				.sort({ createdAt: -1 })
				.limit(filter.limit ?? DEFAULT_JOB_LIST_LIMIT)
				.toArray();
		},

		/** Jobs left in `running` by a crash; safe to re-claim and continue. */
		async findResumable(): Promise<JobDoc[]> {
			return collection.find({ status: 'running' }).sort({ createdAt: 1 }).toArray();
		},

		/**
		 * Atomically move a pending/running job into `running`. Returns null when
		 * the job is missing or already terminal (e.g. cancelled), which lets the
		 * runner abort cleanly instead of resurrecting a cancelled job.
		 */
		async claimJob(id: string): Promise<JobDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			return collection.findOneAndUpdate(
				{ _id: objectId, status: { $in: ['pending', 'running'] } },
				{ $set: { status: 'running', updatedAt: new Date().toISOString() } },
				{ returnDocument: 'after' }
			);
		},

		/**
		 * Terminal transition used by the runners. Writes the progress fields and
		 * the terminal status, but never overwrites a cancellation: if the job was
		 * cancelled while the final batch was in flight, the stored `cancelled` row
		 * wins. Returns the stored job after the attempt.
		 */
		async finishJob(id: string, updates: Partial<JobDoc>): Promise<JobDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			const { _id: _ignored, ...rest } = updates;
			const filter: Filter<JobDoc> =
				rest.status === 'cancelled'
					? { _id: objectId }
					: { _id: objectId, status: { $ne: 'cancelled' } };
			const updated = await collection.findOneAndUpdate(
				filter,
				{ $set: { ...rest, updatedAt: new Date().toISOString() } },
				{ returnDocument: 'after' }
			);
			return updated ?? collection.findOne({ _id: objectId });
		}
	};
}

export type JobStore = ReturnType<typeof createJobModel>;

export const JobModel = createJobModel(jobsCollection);
