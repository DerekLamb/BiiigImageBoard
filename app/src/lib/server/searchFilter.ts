import {
	normalizeSearchTerm,
	parseSearchQuery,
	searchTermPattern,
	type ParsedSearchQuery
} from '$lib/searchQuery';

/** Match a term against the indexed tags + positive-prompt search terms. */
function fieldCondition(term: string): Record<string, unknown> | null {
	const normalized = normalizeSearchTerm(term);
	if (!normalized) return null;
	return { searchTerms: normalized };
}

/** Match a term against the user's tags only (legacy `notag` semantics). */
function tagCondition(term: string) {
	return { tags: { $regex: searchTermPattern(term), $options: 'i' } };
}

/**
 * Build a Mongo filter from already-parsed include/exclude terms. Every include
 * term must match, every exclude term must not match (tags or positive prompt).
 */
export function buildImageFilter(
	include: readonly string[],
	exclude: readonly string[] = []
): Record<string, unknown> {
	const filter: Record<string, unknown> = {};
	const positive = include
		.map(fieldCondition)
		.filter((condition): condition is Record<string, unknown> => condition !== null);
	if (positive.length > 0) filter.$and = positive;

	const negative = exclude
		.map(fieldCondition)
		.filter((condition): condition is Record<string, unknown> => condition !== null);
	if (negative.length > 0) filter.$nor = negative;

	return filter;
}

/**
 * Parse the `search` query string (stackable terms, `-` exclusions, quoted
 * phrases) and combine it with the legacy `notag` parameter.
 */
export function buildImageSearchFilter(
	searchTerm: string,
	notag?: string | string[]
): Record<string, unknown> {
	const parsed: ParsedSearchQuery = parseSearchQuery(searchTerm ?? '');
	const notagList = (Array.isArray(notag) ? notag : notag ? [notag] : [])
		.map((tag) => tag.trim())
		.filter(Boolean);

	const filter: Record<string, unknown> = {};
	const positive = parsed.include
		.map(fieldCondition)
		.filter((condition): condition is Record<string, unknown> => condition !== null);
	if (positive.length > 0) filter.$and = positive;

	const negative: unknown[] = parsed.exclude
		.map(fieldCondition)
		.filter((condition): condition is Record<string, unknown> => condition !== null);
	for (const tag of notagList) negative.push(tagCondition(tag));
	if (negative.length > 0) filter.$nor = negative;

	return filter;
}
