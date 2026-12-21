import { normalizeSearchTerm } from './searchQuery';

export interface SearchTermSource {
	tags?: unknown;
	embPrompt?: {
		positive?: unknown;
	} | null;
}

function addEntry(dest: Set<string>, raw: unknown): void {
	if (typeof raw !== 'string') return;
	const normalized = normalizeSearchTerm(raw);
	if (!normalized) return;
	dest.add(normalized);
	// A multi-word tag/prompt phrase should still be findable by one of its
	// words (e.g. "hair" matches "long hair"), matching the old regex behavior
	// at word boundaries without forcing a collection scan.
	for (const word of normalized.split(' ')) {
		if (word) dest.add(word);
	}
}

function addEntries(dest: Set<string>, value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) addEntry(dest, item);
		return;
	}
	addEntry(dest, value);
}

/**
 * Build the materialized, indexed search terms for an image document from its
 * tags and positive prompt entries. Stored as `searchTerms` on the image doc so
 * Mongo can answer searches from a multikey index instead of scanning and
 * regex-matching every image document.
 */
export function buildSearchTerms(source: SearchTermSource): string[] {
	const terms = new Set<string>();
	addEntries(terms, source.tags);
	addEntries(terms, source.embPrompt?.positive);
	return [...terms];
}
