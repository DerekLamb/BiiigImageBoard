import { ObjectId, type Collection } from 'mongodb';
import { maintenanceRunsCollection } from '$lib/db.server';

export type MaintenanceTrigger = 'manual' | 'schedule' | 'boot';
export type MaintenanceRunStatus = 'running' | 'completed' | 'failed' | 'skipped';

export interface MaintenanceRunDoc {
	_id: ObjectId;
	task: string;
	trigger: MaintenanceTrigger;
	status: MaintenanceRunStatus;
	startedAt: string;
	completedAt?: string;
	updatedAt: string;
	error?: string;
	result?: Record<string, unknown>;
}

export interface CreateMaintenanceRunInput {
	task: string;
	trigger: MaintenanceTrigger;
	startedAt: string;
}

export interface MaintenanceRunListFilter {
	task?: string;
	status?: MaintenanceRunStatus;
	limit?: number;
}

const DEFAULT_LIST_LIMIT = 50;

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
export function createMaintenanceModel(collection: Collection<MaintenanceRunDoc>) {
	return {
		async createRun(input: CreateMaintenanceRunInput): Promise<MaintenanceRunDoc> {
			const document: MaintenanceRunDoc = {
				_id: new ObjectId(),
				task: input.task,
				trigger: input.trigger,
				status: 'running',
				startedAt: input.startedAt,
				updatedAt: input.startedAt
			};
			await collection.insertOne(document);
			return document;
		},

		async getRun(id: string): Promise<MaintenanceRunDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			return collection.findOne({ _id: objectId });
		},

		async finishRun(
			id: string,
			updates: Partial<Pick<MaintenanceRunDoc, 'status' | 'completedAt' | 'error' | 'result'>>
		): Promise<MaintenanceRunDoc | null> {
			const objectId = toObjectId(id);
			if (!objectId) return null;
			return collection.findOneAndUpdate(
				{ _id: objectId },
				{ $set: { ...updates, updatedAt: new Date().toISOString() } },
				{ returnDocument: 'after' }
			);
		},

		async listRuns(filter: MaintenanceRunListFilter = {}): Promise<MaintenanceRunDoc[]> {
			const query: Record<string, unknown> = {};
			if (filter.task) query.task = filter.task;
			if (filter.status) query.status = filter.status;
			return collection
				.find(query)
				.sort({ startedAt: -1 })
				.limit(filter.limit ?? DEFAULT_LIST_LIMIT)
				.toArray();
		},

		async latestRun(task: string): Promise<MaintenanceRunDoc | null> {
			const rows = await collection.find({ task }).sort({ startedAt: -1 }).limit(1).toArray();
			return rows[0] ?? null;
		},

		/**
		 * A process restart cannot leave a maintenance run stuck in `running`
		 * forever: generic maintenance spawns are not resumed, they are idempotent
		 * and will fire again on the next schedule or manual request.
		 */
		async failInterrupted(now: string): Promise<number> {
			const result = await collection.updateMany(
				{ status: 'running' },
				{
					$set: {
						status: 'failed',
						error: 'Interrupted by server restart',
						completedAt: now,
						updatedAt: now
					}
				}
			);
			return result.modifiedCount;
		}
	};
}

export type MaintenanceStore = ReturnType<typeof createMaintenanceModel>;

export const MaintenanceModel = createMaintenanceModel(maintenanceRunsCollection);
