import { parseSearchQuery, searchTermPattern } from './searchQuery';

/**
 * Legacy helper kept for callers that want the old filter shape. Mirrors
 * `$lib/server/searchFilter.ts` without importing server-only modules.
 */
export default function txtToSearchParam(searchTerm: string) {
	const { include, exclude } = parseSearchQuery(searchTerm);
	const match = (term: string) => {
		const regex = { $regex: searchTermPattern(term), $options: 'i' };
		return { $or: [{ tags: regex }, { 'embPrompt.positive': regex }] };
	};
	const filter: Record<string, unknown> = {};
	if (include.length > 0) filter.$and = include.map(match);
	if (exclude.length > 0) filter.$nor = exclude.map(match);
	return filter;
}
