import type {
	MaintenanceRunDoc,
	MaintenanceStore,
	MaintenanceTrigger
} from '$lib/server/models/maintenanceModel';

export interface MaintenanceTaskResult {
	skipped?: boolean;
	[key: string]: unknown;
}

export interface MaintenanceTask {
	name: string;
	description: string;
	/** Resolved on every check; 0 or less means manual-only. */
	scheduleMs: () => number;
	run: () => Promise<MaintenanceTaskResult | void>;
}

export interface StartedMaintenanceRun {
	runId: string;
	run: MaintenanceRunDoc;
	completed: Promise<MaintenanceRunDoc>;
}

export interface MaintenanceTaskStatus {
	name: string;
	description: string;
	intervalMs: number;
	running: boolean;
	runningRunId?: string;
	lastRun?: MaintenanceRunDoc;
}

export interface MaintenanceSchedulerDeps {
	store: Pick<
		MaintenanceStore,
		'createRun' | 'finishRun' | 'listRuns' | 'latestRun' | 'failInterrupted'
	>;
	tasks: MaintenanceTask[];
	now?: () => number;
	logger?: Pick<Console, 'error' | 'warn' | 'log'>;
	/** Let the server settle before the first scheduled sweep. */
	firstRunDelayMs?: number;
	tickIntervalMs?: number;
}

export class MaintenanceTaskNotFoundError extends Error {
	readonly status = 404;
	constructor(task: string) {
		super(`Unknown maintenance task: ${task}`);
		this.name = 'MaintenanceTaskNotFoundError';
	}
}

export class MaintenanceRunConflictError extends Error {
	readonly status = 409;
	constructor(task: string) {
		super(`Maintenance task "${task}" is already running`);
		this.name = 'MaintenanceRunConflictError';
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function safeIntervalMs(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Fires registered maintenance tasks manually or on an interval schedule.
 *
 * Each fire creates a durable `maintenanceRuns` row and is guarded by an
 * in-process lock, so a slow task cannot overlap itself. Registered tasks are
 * idempotent by design (incremental embedding, map place, image processing,
 * trash purge), which also makes restart recovery safe: stale `running` rows
 * are failed on start and the next schedule/manual trigger simply runs again.
 */
export class MaintenanceScheduler {
	private readonly store: MaintenanceSchedulerDeps['store'];
	private readonly tasks: MaintenanceTask[];
	private readonly tasksByName: Map<string, MaintenanceTask>;
	private readonly now: () => number;
	private readonly logger: Pick<Console, 'error' | 'warn' | 'log'>;
	private readonly firstRunDelayMs: number;
	private readonly tickIntervalMs: number;
	private readonly active = new Map<string, string>();
	private startedAt = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private firstTimer: ReturnType<typeof setTimeout> | null = null;
	private tickInFlight = false;

	constructor(deps: MaintenanceSchedulerDeps) {
		this.store = deps.store;
		this.tasks = deps.tasks;
		this.tasksByName = new Map(deps.tasks.map((task) => [task.name, task]));
		this.now = deps.now ?? Date.now;
		this.logger = deps.logger ?? console;
		this.firstRunDelayMs = deps.firstRunDelayMs ?? 60_000;
		this.tickIntervalMs = deps.tickIntervalMs ?? 60_000;
	}

	getTask(name: string): MaintenanceTask | null {
		return this.tasksByName.get(name) ?? null;
	}

	listTasks(): MaintenanceTask[] {
		return [...this.tasks];
	}

	isRunning(name: string): boolean {
		return this.active.has(name);
	}

	async fire(name: string, trigger: MaintenanceTrigger = 'manual'): Promise<StartedMaintenanceRun> {
		const task = this.tasksByName.get(name);
		if (!task) {
			throw new MaintenanceTaskNotFoundError(name);
		}
		if (this.active.has(name)) {
			throw new MaintenanceRunConflictError(name);
		}

		// Reserve before the first await so two concurrent fires cannot both pass
		// the guard while `createRun` is in flight.
		this.active.set(name, 'pending');
		const startedAt = new Date(this.now()).toISOString();
		let run: MaintenanceRunDoc;
		try {
			run = await this.store.createRun({ task: name, trigger, startedAt });
		} catch (error) {
			this.active.delete(name);
			throw error;
		}
		const runId = run._id.toString();
		this.active.set(name, runId);

		const completed = this.execute(task, run).catch((error) => {
			// finishRun itself failed (usually a lost DB). Do not leak an unhandled
			// rejection from a scheduled fire; report the run as failed locally.
			this.logger.error(`Maintenance task ${name} could not persist result:`, errorMessage(error));
			return {
				...run,
				status: 'failed' as const,
				error: errorMessage(error),
				completedAt: new Date(this.now()).toISOString()
			};
		});

		return { runId, run, completed };
	}

	private async execute(task: MaintenanceTask, run: MaintenanceRunDoc): Promise<MaintenanceRunDoc> {
		const runId = run._id.toString();
		try {
			const result = await task.run();
			const skipped = result?.skipped === true;
			const stored = await this.store.finishRun(runId, {
				status: skipped ? 'skipped' : 'completed',
				result: result ?? {},
				completedAt: new Date(this.now()).toISOString()
			});
			return stored ?? run;
		} catch (error) {
			const message = errorMessage(error);
			this.logger.error(`Maintenance task ${task.name} failed: ${message}`);
			const stored = await this.store.finishRun(runId, {
				status: 'failed',
				error: message,
				completedAt: new Date(this.now()).toISOString()
			});
			return stored ?? run;
		} finally {
			this.active.delete(task.name);
		}
	}

	/**
	 * Start the scheduler timer. Safe to call more than once; a second call is a
	 * no-op while the timer is active.
	 */
	start(): void {
		if (this.timer) return;
		this.startedAt = this.now();

		void this.store.failInterrupted(new Date(this.startedAt).toISOString()).catch((error) => {
			this.logger.error('Failed to mark interrupted maintenance runs:', errorMessage(error));
		});

		this.firstTimer = setTimeout(() => {
			void this.tick();
		}, this.firstRunDelayMs);
		this.firstTimer.unref?.();

		this.timer = setInterval(() => {
			void this.tick();
		}, this.tickIntervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (this.firstTimer) {
			clearTimeout(this.firstTimer);
			this.firstTimer = null;
		}
	}

	/** Check schedules once (exposed for tests and forced sweeps). */
	async tick(): Promise<void> {
		if (this.tickInFlight) return;
		this.tickInFlight = true;
		try {
			const now = this.now();
			for (const task of this.tasks) {
				if (this.active.has(task.name)) continue;
				const intervalMs = safeIntervalMs(task.scheduleMs());
				if (intervalMs <= 0) continue;

				const last = await this.store.latestRun(task.name);
				let due: boolean;
				if (!last) {
					// First run happens after the startup delay (tick itself is
					// deferred, so a fresh start is due immediately here).
					due = this.startedAt === 0 || now - this.startedAt >= this.firstRunDelayMs;
				} else {
					const lastAt = Date.parse(last.completedAt ?? last.startedAt ?? last.updatedAt);
					due = !Number.isFinite(lastAt) || now - lastAt >= intervalMs;
				}
				if (!due) continue;

				try {
					await this.fire(task.name, 'schedule');
				} catch (error) {
					if (error instanceof MaintenanceRunConflictError) continue;
					this.logger.error(`Failed to fire maintenance task ${task.name}: ${errorMessage(error)}`);
				}
			}
		} finally {
			this.tickInFlight = false;
		}
	}

	async listStatuses(): Promise<MaintenanceTaskStatus[]> {
		const statuses: MaintenanceTaskStatus[] = [];
		for (const task of this.tasks) {
			const lastRun = await this.store.latestRun(task.name);
			const runningRunId = this.active.get(task.name);
			const status: MaintenanceTaskStatus = {
				name: task.name,
				description: task.description,
				intervalMs: safeIntervalMs(task.scheduleMs()),
				running: runningRunId !== undefined
			};
			if (runningRunId !== undefined) status.runningRunId = runningRunId;
			if (lastRun) status.lastRun = lastRun;
			statuses.push(status);
		}
		return statuses;
	}
}
