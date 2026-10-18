import { json, type RequestHandler } from '@sveltejs/kit';
import { isAdmin } from '$lib/auth';
import {
	startMapJob,
	listMapJobs,
	MapJobConflictError,
	MapJobValidationError
} from '$lib/server/services/embedding/mapJob';
import type { MapFitMode, MapFitParams } from '$lib/server/services/embedding/types';

/**
 * GET /api/map/jobs
 * List recent map jobs (newest first); any logged-in user may poll status.
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const jobs = await listMapJobs({ type: 'map' });
	return json({ jobs: jobs.map((job) => ({ ...job, _id: job._id.toString() })) });
};

/**
 * POST /api/map/jobs (admin)
 * Body: { modelKey, mode: 'refit' | 'place', params? } -> { jobId }
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	if (!isAdmin(locals.user)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	let body: { modelKey?: unknown; mode?: unknown; params?: unknown };
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid JSON body' }, { status: 400 });
	}

	const mode = body?.mode as MapFitMode;
	if (mode !== 'refit' && mode !== 'place') {
		return json({ error: 'mode must be "refit" or "place"' }, { status: 400 });
	}
	if (body?.modelKey !== undefined && typeof body.modelKey !== 'string') {
		return json({ error: 'modelKey must be a string' }, { status: 400 });
	}
	if (
		body?.params !== undefined &&
		(typeof body.params !== 'object' || body.params === null || Array.isArray(body.params))
	) {
		return json({ error: 'params must be an object' }, { status: 400 });
	}

	try {
		const { jobId } = await startMapJob({
			modelKey: body.modelKey as string | undefined,
			mode,
			params: body.params as MapFitParams | undefined
		});
		return json({ jobId });
	} catch (error) {
		if (error instanceof MapJobValidationError || error instanceof MapJobConflictError) {
			return json({ error: error.message }, { status: error.status });
		}
		console.error('Failed to start map job:', error);
		return json({ error: 'Failed to start map job' }, { status: 500 });
	}
};
