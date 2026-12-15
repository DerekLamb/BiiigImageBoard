import { ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import type {
	CreateMaintenanceRunInput,
	MaintenanceRunDoc
} from '$lib/server/models/maintenanceModel';
import {
	MaintenanceRunConflictError,
	MaintenanceScheduler,
	MaintenanceTaskNotFoundError,
	type MaintenanceTask
} from '../scheduler';

function createMemoryStore() {
	const docs = new Map<string, MaintenanceRunDoc>();
	return {
		docs,
		async createRun(input: CreateMaintenanceRunInput): Promise<MaintenanceRunDoc> {
			const doc: MaintenanceRunDoc = {
				_id: new ObjectId(),
				task: input.task,
				trigger: input.trigger,
				status: 'running',
				startedAt: input.startedAt,
				updatedAt: input.startedAt
			};
			docs.set(doc._id.toString(), doc);
			return doc;
		},
		async finishRun(id: string, updates: Partial<MaintenanceRunDoc>) {
			const doc = docs.get(id);
			if (!doc) return null;
			const merged = { ...doc, ...updates, updatedAt: new Date().toISOString() };
			docs.set(id, merged);
			return merged;
		},
		async listRuns(filter: { task?: string; status?: string; limit?: number } = {}) {
			let rows = [...docs.values()];
			if (filter.task) rows = rows.filter((doc) => doc.task === filter.task);
			if (filter.status) rows = rows.filter((doc) => doc.status === filter.status);
			return rows
				.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
				.slice(0, filter.limit ?? 50);
		},
		async latestRun(task: string) {
			const rows = (await this.listRuns({ task, limit: 1 })) as MaintenanceRunDoc[];
			return rows[0] ?? null;
		},
		async failInterrupted(now: string) {
			let changed = 0;
			for (const [id, doc] of docs) {
				if (doc.status !== 'running') continue;
				docs.set(id, {
					...doc,
					status: 'failed',
					error: 'Interrupted by server restart',
					completedAt: now,
					updatedAt: now
				});
				changed += 1;
			}
			return changed;
		}
	};
}

const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('waitFor timed out');
}

describe('MaintenanceScheduler', () => {
	it('fires a task, persists its result, and rejects unknown tasks', async () => {
		const store = createMemoryStore();
		const task: MaintenanceTask = {
			name: 'demo',
			description: 'demo task',
			scheduleMs: () => 0,
			run: async () => ({ touched: 3 })
		};
		const scheduler = new MaintenanceScheduler({ store, tasks: [task], logger });

		const { runId, completed } = await scheduler.fire('demo', 'manual');
		const finished = await completed;

		expect(runId).toBe(finished._id.toString());
		expect(finished.status).toBe('completed');
		expect(finished.trigger).toBe('manual');
		expect(finished.result).toEqual({ touched: 3 });
		expect(store.docs.size).toBe(1);

		await expect(scheduler.fire('missing')).rejects.toBeInstanceOf(MaintenanceTaskNotFoundError);
	});

	it('marks skipped task results as skipped', async () => {
		const store = createMemoryStore();
		const scheduler = new MaintenanceScheduler({
			store,
			tasks: [
				{
					name: 'idle',
					description: 'already running elsewhere',
					scheduleMs: () => 0,
					run: async () => ({ skipped: true, reason: 'busy' })
				}
			],
			logger
		});

		const finished = await (await scheduler.fire('idle')).completed;
		expect(finished.status).toBe('skipped');
		expect(finished.result).toEqual({ skipped: true, reason: 'busy' });
	});

	it('records a failure instead of throwing out of a fire', async () => {
		const store = createMemoryStore();
		const scheduler = new MaintenanceScheduler({
			store,
			tasks: [
				{
					name: 'boom',
					description: 'fails',
					scheduleMs: () => 0,
					run: async () => {
						throw new Error('disk on fire');
					}
				}
			],
			logger
		});

		const finished = await (await scheduler.fire('boom')).completed;
		expect(finished.status).toBe('failed');
		expect(finished.error).toBe('disk on fire');
		expect(logger.error).toHaveBeenCalled();
	});

	it('rejects two concurrent fires before either has created its run', async () => {
		const store = createMemoryStore();
		const scheduler = new MaintenanceScheduler({
			store,
			tasks: [
				{
					name: 'fast',
					description: 'fast',
					scheduleMs: () => 0,
					run: async () => ({ ok: true })
				}
			],
			logger
		});

		const outcomes = await Promise.allSettled([scheduler.fire('fast'), scheduler.fire('fast')]);
		expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
		expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
		const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
		expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(MaintenanceRunConflictError);
	});

	it('rejects overlapping fires of the same task', async () => {
		const store = createMemoryStore();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const scheduler = new MaintenanceScheduler({
			store,
			tasks: [
				{
					name: 'slow',
					description: 'slow',
					scheduleMs: () => 0,
					run: async () => {
						await gate;
						return { ok: true };
					}
				}
			],
			logger
		});

		const first = await scheduler.fire('slow');
		await expect(scheduler.fire('slow')).rejects.toBeInstanceOf(MaintenanceRunConflictError);
		release();
		expect((await first.completed).status).toBe('completed');
	});

	it('schedules only due interval tasks and skips manual-only tasks', async () => {
		const store = createMemoryStore();
		let now = Date.parse('2026-01-01T00:00:00.000Z');
		const scheduledRun = vi.fn(async () => ({ ok: true }));
		const manualRun = vi.fn(async () => ({ ok: true }));

		const scheduler = new MaintenanceScheduler({
			store,
			now: () => now,
			firstRunDelayMs: 1000,
			tasks: [
				{
					name: 'scheduled',
					description: 'every hour',
					scheduleMs: () => 60 * 60 * 1000,
					run: scheduledRun
				},
				{
					name: 'manual',
					description: 'manual only',
					scheduleMs: () => 0,
					run: manualRun
				}
			],
			logger
		});
		scheduler.start();
		try {
			await scheduler.tick();
			// No prior run and scheduler started at `now`: not due until first delay.
			expect(scheduledRun).not.toHaveBeenCalled();

			now += 1000;
			await scheduler.tick();
			await waitFor(() => scheduledRun.mock.calls.length === 1);
			expect(manualRun).not.toHaveBeenCalled();

			// Within the interval: no second run.
			now += 30 * 60 * 1000;
			await scheduler.tick();
			expect(scheduledRun).toHaveBeenCalledTimes(1);

			// Past one hour from completion: due again.
			await waitFor(() => [...store.docs.values()].some((doc) => doc.status === 'completed'));
			now += 61 * 60 * 1000;
			await scheduler.tick();
			await waitFor(() => scheduledRun.mock.calls.length === 2);
		} finally {
			scheduler.stop();
		}
	});

	it('fails stale running records on start so a restart cannot wedge a task', async () => {
		const store = createMemoryStore();
		const stale = await store.createRun({
			task: 'demo',
			trigger: 'schedule',
			startedAt: '2025-01-01T00:00:00.000Z'
		});
		const scheduler = new MaintenanceScheduler({
			store,
			tasks: [],
			logger,
			firstRunDelayMs: 1,
			tickIntervalMs: 1000
		});
		scheduler.start();
		scheduler.stop();
		await waitFor(() => store.docs.get(stale._id.toString())?.status === 'failed');
		expect(store.docs.get(stale._id.toString())?.error).toContain('restart');
	});
});
