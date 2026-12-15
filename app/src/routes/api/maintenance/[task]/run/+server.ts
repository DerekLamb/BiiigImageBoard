import { json, type RequestHandler } from '@sveltejs/kit';
import { isAdmin } from '$lib/auth';
import {
	fireMaintenanceTask,
	MaintenanceRunConflictError,
	MaintenanceTaskNotFoundError
} from '$lib/server/services/maintenance';

/**
 * POST /api/maintenance/[task]/run (admin)
 * Fire a maintenance task immediately. Returns the running run record; poll
 * `GET /api/maintenance` for its final status.
 */
export const POST: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	if (!isAdmin(locals.user)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const task = params.task;
	if (!task) {
		return json({ error: 'Task name is required' }, { status: 400 });
	}

	try {
		const { run } = await fireMaintenanceTask(task, 'manual');
		return json(
			{
				runId: run._id.toString(),
				run: { ...run, _id: run._id.toString() }
			},
			{ status: 202 }
		);
	} catch (error) {
		if (
			error instanceof MaintenanceTaskNotFoundError ||
			error instanceof MaintenanceRunConflictError
		) {
			return json({ error: error.message }, { status: error.status });
		}
		console.error(`Failed to fire maintenance task ${task}:`, error);
		return json({ error: 'Failed to fire maintenance task' }, { status: 500 });
	}
};
