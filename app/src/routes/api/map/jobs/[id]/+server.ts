import { json, type RequestHandler } from '@sveltejs/kit';
import { getMapJob } from '$lib/server/services/embedding/mapJob';

/**
 * GET /api/map/jobs/[id]
 * Poll a single map job (refit/place) by id; any logged-in user.
 */
export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	if (!params.id) {
		return json({ error: 'Job id is required' }, { status: 400 });
	}

	const job = await getMapJob(params.id);
	if (!job) {
		return json({ error: 'Job not found' }, { status: 404 });
	}

	return json({ job: { ...job, _id: job._id.toString() } });
};
