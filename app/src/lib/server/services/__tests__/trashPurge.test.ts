import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const purge = vi.fn();

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('../trashService', () => ({ trashService: { purge: (days: number) => purge(days) } }));

const { runTrashPurge, bootstrapTrashPurge, stopTrashPurge, trashRetentionDays } =
	await import('../trashPurge');

beforeEach(() => {
	purge.mockReset();
	purge.mockResolvedValue({ purged: 0, failed: 0 });
	stopTrashPurge();
});

afterEach(() => {
	stopTrashPurge();
	vi.useRealTimers();
});

describe('trashPurge', () => {
	it('purges with the 7 day default', async () => {
		const result = await runTrashPurge();

		expect(trashRetentionDays()).toBe(7);
		expect(purge).toHaveBeenCalledWith(7);
		expect(result).toEqual({ purged: 0, failed: 0 });
	});

	it('returns null instead of throwing when the purge fails', async () => {
		purge.mockRejectedValueOnce(new Error('disk on fire'));

		await expect(runTrashPurge()).resolves.toBeNull();
	});

	it('ignores a second concurrent sweep', async () => {
		let release: () => void = () => {};
		purge.mockImplementationOnce(
			() => new Promise((resolve) => (release = () => resolve({ purged: 1, failed: 0 })))
		);

		const first = runTrashPurge();
		const second = await runTrashPurge();
		expect(second).toBeNull();

		release();
		await expect(first).resolves.toEqual({ purged: 1, failed: 0 });
	});

	it('starts one timer and stays idempotent', async () => {
		vi.useFakeTimers();
		const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

		bootstrapTrashPurge();
		bootstrapTrashPurge();

		expect(setIntervalSpy).toHaveBeenCalledTimes(1);

		// The first sweep is deferred, so nothing runs synchronously.
		expect(purge).not.toHaveBeenCalled();

		vi.advanceTimersByTime(60_000);
		await vi.waitFor(() => expect(purge).toHaveBeenCalledTimes(1));

		setIntervalSpy.mockRestore();
	});
});
