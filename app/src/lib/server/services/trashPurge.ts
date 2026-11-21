/**
 * Trash purge scheduler.
 *
 * `trashService.purge()` exists but nothing called it, so `trash/` only ever
 * grew. This wires it to a timer the same way the embedding/map jobs are wired
 * in `hooks.server.ts`: one `bootstrap*` function, HMR-safe via a globalThis
 * flag, non-blocking on startup.
 *
 * Kept out of `cleanupService.ts` on purpose — that module orchestrates ComfyUI
 * image operations and has no scheduling of its own; putting a timer there would
 * make the import graph heavier for every caller that just wants a cleanup job.
 *
 * Retention defaults to 7 days. Override with `TRASH_RETENTION_DAYS` and
 * `TRASH_PURGE_INTERVAL_HOURS` in the environment.
 */

import { env } from '$env/dynamic/private';
import { trashService } from './trashService';

const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_INTERVAL_HOURS = 24;
/** Let the server finish starting before the first sweep. */
const FIRST_RUN_DELAY_MS = 60_000;

const state = globalThis as typeof globalThis & {
	__bibTrashPurgeStarted?: boolean;
	__bibTrashPurgeTimer?: ReturnType<typeof setInterval>;
	__bibTrashPurgeRunning?: boolean;
};

function positiveNumber(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function trashRetentionDays(): number {
	return positiveNumber(env.TRASH_RETENTION_DAYS, DEFAULT_RETENTION_DAYS);
}

export function trashPurgeIntervalMs(): number {
	return positiveNumber(env.TRASH_PURGE_INTERVAL_HOURS, DEFAULT_INTERVAL_HOURS) * 60 * 60 * 1000;
}

/**
 * One sweep. Never throws: a failed purge is logged and reported as `null` so a
 * timer tick cannot take the process down.
 */
export async function runTrashPurge(): Promise<{ purged: number; failed: number } | null> {
	if (state.__bibTrashPurgeRunning) return null;
	state.__bibTrashPurgeRunning = true;

	try {
		const retention = trashRetentionDays();
		const result = await trashService.purge(retention);
		if (result.purged > 0 || result.failed > 0) {
			console.log(
				`[trash] purged ${result.purged} item(s) older than ${retention} day(s)` +
					(result.failed > 0 ? `, ${result.failed} failed` : '')
			);
		}
		return result;
	} catch (error) {
		console.error('[trash] purge failed:', error);
		return null;
	} finally {
		state.__bibTrashPurgeRunning = false;
	}
}

/**
 * Wire-in point for `hooks.server.ts`. Runs once per process: the flag lives on
 * globalThis so it survives the module reloads that `hooks.server.ts` triggers
 * on edit during dev.
 */
export function bootstrapTrashPurge(): void {
	if (state.__bibTrashPurgeStarted) return;
	state.__bibTrashPurgeStarted = true;

	setTimeout(() => {
		void runTrashPurge();
	}, FIRST_RUN_DELAY_MS).unref?.();

	state.__bibTrashPurgeTimer = setInterval(() => {
		void runTrashPurge();
	}, trashPurgeIntervalMs());
	// Do not hold the process open just for the purge timer.
	state.__bibTrashPurgeTimer.unref?.();
}

/** Stop the timer and clear the guard. Used by tests. */
export function stopTrashPurge(): void {
	if (state.__bibTrashPurgeTimer) {
		clearInterval(state.__bibTrashPurgeTimer);
		state.__bibTrashPurgeTimer = undefined;
	}
	state.__bibTrashPurgeStarted = false;
}
