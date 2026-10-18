import { json, type RequestHandler } from '@sveltejs/kit';
import { isAdmin } from '$lib/auth';
import {
	listEmbeddingJobs,
	startEmbeddingJob,
	EmbeddingJobConflictError,
	EmbeddingJobValidationError,
	type EmbeddingJobMode
} from '$lib/server/services/embedding/embeddingJob';
import { serializeJob } from './_serialize';

/**
 * GET /api/embedding/jobs
 * List recent embedding jobs (newest first).
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const jobs = await listEmbeddingJobs({ type: 'embedding' });
	return json({ jobs: jobs.map(serializeJob) });
};

/**
 * POST /api/embedding/jobs (admin)
 * Body: { modelKey?, mode: 'incremental' | 'full', limit? }
 */
export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}
	if (!isAdmin(locals.user)) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	let body: { modelKey?: unknown; mode?: unknown; limit?: unknown };
	try {
		body = await request.json();
	} catch {
		return json({ error: 'Invalid JSON body' }, { status: 400 });
	}

	const mode = body?.mode as EmbeddingJobMode;
	if (mode !== 'incremental' && mode !== 'full') {
		return json({ error: 'mode must be "incremental" or "full"' }, { status: 400 });
	}
	if (body?.modelKey !== undefined && typeof body.modelKey !== 'string') {
		return json({ error: 'modelKey must be a string' }, { status: 400 });
	}
	if (body?.limit !== undefined && (!Number.isInteger(body.limit) || (body.limit as number) <= 0)) {
		return json({ error: 'limit must be a positive integer' }, { status: 400 });
	}

	try {
		const { jobId } = await startEmbeddingJob({
			modelKey: body.modelKey as string | undefined,
			mode,
			limit: body.limit as number | undefined
		});
		return json({ jobId });
	} catch (error) {
		if (error instanceof EmbeddingJobValidationError) {
			return json({ error: error.message }, { status: error.status });
		}
		if (error instanceof EmbeddingJobConflictError) {
			return json({ error: error.message }, { status: error.status });
		}
		console.error('Failed to start embedding job:', error);
		return json({ error: 'Failed to start embedding job' }, { status: 500 });
	}
};
