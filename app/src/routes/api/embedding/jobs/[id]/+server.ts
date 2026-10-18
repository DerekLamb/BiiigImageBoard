import { json, type RequestHandler } from '@sveltejs/kit';
import { getEmbeddingJob } from '$lib/server/services/embedding/embeddingJob';
import { serializeJob } from '../_serialize';

/**
 * GET /api/embedding/jobs/[id]
 */
export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	if (!params.id) {
		return json({ error: 'Job id is required' }, { status: 400 });
	}

	const job = await getEmbeddingJob(params.id);
	if (!job) {
		return json({ error: 'Job not found' }, { status: 404 });
	}

	return json({ job: serializeJob(job) });
};
