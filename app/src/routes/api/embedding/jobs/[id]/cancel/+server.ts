import { json, type RequestHandler } from '@sveltejs/kit';
import { isAdmin } from '$lib/auth';
import { cancelEmbeddingJob } from '$lib/server/services/embedding/embeddingJob';
import { serializeJob } from '../../_serialize';

/**
 * POST /api/embedding/jobs/[id]/cancel (admin)
 * Requests cooperative cancellation; the runner stops at the next batch boundary.
 */
export const POST: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	if (!isAdmin(locals.user)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	if (!params.id) {
		return json({ error: 'Job id is required' }, { status: 400 });
	}

	const job = await cancelEmbeddingJob(params.id);
	if (!job) {
		return json({ error: 'Job not found' }, { status: 404 });
	}

	return json({ job: serializeJob(job) });
};
