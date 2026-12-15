import { TagModel, type TagCount } from '$lib/server/models/tagModel';

export const load = async () => {
	let tags: TagCount[] = [];
	try {
		tags = await TagModel.getCounts();
	} catch (e) {
		console.error(e);
		try {
			// Fallback for deployments where the aggregation is unavailable.
			const names = await TagModel.getAll();
			tags = names.map((tag) => ({ tag: String(tag), count: 1 }));
		} catch (fallbackError) {
			console.error(fallbackError);
		}
	}
	return { tags };
};
