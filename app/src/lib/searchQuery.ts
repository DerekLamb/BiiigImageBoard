/**
 * Shared search query syntax for tag/prompt search.
 *
 * Terms are stackable (all positive terms must match) and searched across both
 * the user's `tags` and the extracted `embPrompt.positive` entries:
 *
 *   cat portrait          both terms required (AND)
 *   -dog                  exclude images matching "dog" in tags or positive prompts
 *   "long hair"           keep a phrase together
 *   -"low quality"        exclude a phrase
 *   long_hair             `_`, `-` and whitespace are interchangeable in matching
 *
 * Order is preserved, duplicates are removed, and the term list is bounded so a
 * malicious query cannot generate an unbounded Mongo filter.
 */

export interface ParsedSearchQuery {
	include: string[];
	exclude: string[];
}

export const MAX_SEARCH_TERMS = 32;
export const MAX_SEARCH_TERM_LENGTH = 120;

export function parseSearchQuery(input: string): ParsedSearchQuery {
	const include: string[] = [];
	const exclude: string[] = [];
	const seenInclude = new Set<string>();
	const seenExclude = new Set<string>();

	let current = '';
	let quote: '"' | "'" | null = null;
	let negate = false;
	let hasContent = false;

	const pushCurrent = () => {
		const term = current.trim().slice(0, MAX_SEARCH_TERM_LENGTH);
		if (term) {
			const key = term.toLowerCase();
			if (negate) {
				if (!seenExclude.has(key) && exclude.length < MAX_SEARCH_TERMS) {
					seenExclude.add(key);
					exclude.push(term);
				}
			} else if (!seenInclude.has(key) && include.length < MAX_SEARCH_TERMS) {
				seenInclude.add(key);
				include.push(term);
			}
		}
		current = '';
		negate = false;
		hasContent = false;
	};

	for (const ch of input ?? '') {
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}

		if (ch === '"' || ch === "'") {
			quote = ch;
			hasContent = true;
			continue;
		}

		if (/\s/.test(ch)) {
			pushCurrent();
			continue;
		}

		if (ch === '-' && !current && !hasContent) {
			negate = true;
			continue;
		}

		current += ch;
		hasContent = true;
	}

	pushCurrent();
	return { include, exclude };
}

export function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Canonical form used by the indexed search field: lowercase and collapse
 * whitespace, underscores and hyphens into single spaces. `long_hair`,
 * `long-hair` and `long hair` all normalize to `long hair`.
 */
export function normalizeSearchTerm(value: string): string {
	return (value ?? '')
		.trim()
		.toLowerCase()
		.split(/[\s_-]+/)
		.filter((part) => part.length > 0)
		.join(' ');
}

/**
 * Build a regex pattern for a legacy term matcher where spaces, underscores and
 * hyphens are treated as equivalent separators.
 */
export function searchTermPattern(term: string): string {
	const parts = term
		.trim()
		.split(/[\s_-]+/)
		.filter((part) => part.length > 0);
	if (parts.length === 0) return escapeRegex(term.trim());
	return parts.map(escapeRegex).join('[\\s_-]+');
}
