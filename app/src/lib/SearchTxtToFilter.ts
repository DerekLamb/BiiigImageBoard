import { normalizeSearchTerm, parseSearchQuery } from './searchQuery';

/**
 * Legacy helper kept for callers that want the old filter shape. Mirrors
 * `$lib/server/searchFilter.ts` without importing server-only modules.
 */
export default function txtToSearchParam(searchTerm: string) {
	const { include, exclude } = parseSearchQuery(searchTerm);
	const match = (term: string) => {
		const normalized = normalizeSearchTerm(term);
		return normalized ? { searchTerms: normalized } : null;
	};
	const filter: Record<string, unknown> = {};
	const positive = include.map(match).filter((condition) => condition !== null);
	const negative = exclude.map(match).filter((condition) => condition !== null);
	if (positive.length > 0) filter.$and = positive;
	if (negative.length > 0) filter.$nor = negative;
	return filter;
}
