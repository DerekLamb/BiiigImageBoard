import { json, type RequestHandler } from '@sveltejs/kit';
import { listMaintenanceRuns, listMaintenanceStatuses } from '$lib/server/services/maintenance';
import type { MaintenanceRunDoc } from '$lib/server/models/maintenanceModel';

function serializeRun(run: MaintenanceRunDoc) {
	return { ...run, _id: run._id.toString() };
}

/**
 * GET /api/maintenance
 * List registered maintenance tasks with their schedule / last run, plus recent
 * run history. Any authenticated user may inspect status; only admins may fire.
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const [tasks, runs] = await Promise.all([listMaintenanceStatuses(), listMaintenanceRuns(50)]);
	return json({
		tasks: tasks.map((task) => ({
			...task,
			lastRun: task.lastRun ? serializeRun(task.lastRun) : undefined
		})),
		runs: runs.map(serializeRun)
	});
};
