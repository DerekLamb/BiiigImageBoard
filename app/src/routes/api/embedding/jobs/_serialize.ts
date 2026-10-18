import type { JobDoc } from '$lib/server/models/jobModel';

/** JSON-safe view of a JobDoc (ObjectId `_id` -> string). */
export function serializeJob(job: JobDoc) {
	return { ...job, _id: job._id.toString() };
}
