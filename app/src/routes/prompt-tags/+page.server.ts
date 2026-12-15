import { TagModel, type TagCount } from '$lib/server/models/tagModel';

export const load = async () => {
	let tags: TagCount[] = [];
	try {
		tags = await TagModel.getPromptCounts(2);
	} catch (e) {
		console.error(e);
	}
	return { tags };
};
