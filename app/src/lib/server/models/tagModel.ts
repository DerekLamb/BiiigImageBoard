import { imageCollection } from '$lib/db.server';

export interface TagCount {
	tag: string;
	count: number;
}

export const TagModel = {
	async getAll() {
		let tags = await imageCollection.distinct('tags');
		let filtered = tags.filter((tag) => tag);
		return filtered;
	},

	/** Distinct tags with the number of images carrying each tag, most used first. */
	async getCounts(): Promise<TagCount[]> {
		const rows = await imageCollection
			.aggregate([
				{ $match: { tags: { $exists: true, $ne: null } } },
				{ $unwind: '$tags' },
				{ $match: { tags: { $type: 'string', $ne: '' } } },
				{ $group: { _id: '$tags', count: { $sum: 1 } } },
				{ $sort: { count: -1, _id: 1 } }
			])
			.toArray();
		return rows.map((row) => ({ tag: String(row._id), count: Number(row.count) }));
	},

	/**
	 * Most-used comma-separated positive prompt terms, limited to 1–*maxWords*
	 * words per term (default 2) so long prompt sentences do not dominate the
	 * cloud. Case is normalized for grouping.
	 */
	async getPromptCounts(maxWords = 2): Promise<TagCount[]> {
		const wordLimit = Number.isInteger(maxWords) && maxWords > 0 ? maxWords : 2;
		const rows = await imageCollection
			.aggregate([
				{
					$match: {
						'embPrompt.positive': { $exists: true, $ne: null }
					}
				},
				{ $unwind: '$embPrompt.positive' },
				{
					$match: {
						'embPrompt.positive': { $type: 'string', $ne: '' }
					}
				},
				{
					$project: {
						prompt: { $trim: { input: '$embPrompt.positive' } }
					}
				},
				{ $match: { prompt: { $ne: '' } } },
				{
					$addFields: {
						wordCount: {
							$size: {
								$regexFindAll: { input: '$prompt', regex: '\\S+' }
							}
						}
					}
				},
				{ $match: { wordCount: { $gte: 1, $lte: wordLimit } } },
				{
					$group: {
						_id: { $toLower: '$prompt' },
						count: { $sum: 1 }
					}
				},
				{ $sort: { count: -1, _id: 1 } }
			])
			.toArray();
		return rows.map((row) => ({ tag: String(row._id), count: Number(row.count) }));
	}
};
