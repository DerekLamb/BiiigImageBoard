import { describe, expect, it } from 'vitest';
import {
	parseSearchQuery,
	searchTermPattern,
	escapeRegex,
	normalizeSearchTerm
} from '$lib/searchQuery';
import { buildSearchTerms } from '$lib/searchTerms';
import { buildImageFilter, buildImageSearchFilter } from '../searchFilter';

describe('parseSearchQuery', () => {
	it('stacks positive terms in order and removes duplicates', () => {
		expect(parseSearchQuery('cat   portrait CAT')).toEqual({
			include: ['cat', 'portrait'],
			exclude: []
		});
	});

	it('supports negative terms and quoted phrases', () => {
		expect(parseSearchQuery('-dog "long hair" -"low quality" long_hair')).toEqual({
			include: ['long hair', 'long_hair'],
			exclude: ['dog', 'low quality']
		});
	});

	it('handles an empty query', () => {
		expect(parseSearchQuery('   ')).toEqual({ include: [], exclude: [] });
	});
});

describe('normalizeSearchTerm', () => {
	it('lowercases and treats spaces, underscores and hyphens as equivalent separators', () => {
		expect(normalizeSearchTerm('Long_Hair')).toBe('long hair');
		expect(normalizeSearchTerm('long-hair')).toBe('long hair');
		expect(normalizeSearchTerm('  Long   Hair ')).toBe('long hair');
		expect(normalizeSearchTerm('1girl')).toBe('1girl');
		expect(normalizeSearchTerm('___')).toBe('');
	});
});

describe('buildSearchTerms', () => {
	it('indexes normalized tags and positive prompts, plus words inside phrases', () => {
		expect(
			buildSearchTerms({
				tags: ['Long_Hair', 'cat'],
				embPrompt: { positive: ['Best Quality', 'cat'] }
			}).sort()
		).toEqual(['best', 'best quality', 'cat', 'hair', 'long', 'long hair', 'quality'].sort());
	});

	it('ignores missing and non-string prompt values', () => {
		expect(
			buildSearchTerms({ tags: ['', '  '], embPrompt: { positive: [null, 7, 'solo'] } })
		).toEqual(['solo']);
	});
});

describe('searchTermPattern', () => {
	it('treats spaces, underscores and hyphens as equivalent separators', () => {
		expect(searchTermPattern('long_hair')).toBe('long[\\s_-]+hair');
		expect(searchTermPattern('long hair')).toBe('long[\\s_-]+hair');
		expect(searchTermPattern('cat')).toBe('cat');
	});

	it('escapes regex metacharacters in terms', () => {
		expect(escapeRegex('a.b+c')).toBe('a\\.b\\+c');
		expect(searchTermPattern('a.b')).toBe('a\\.b');
	});
});

describe('buildImageSearchFilter', () => {
	it('matches each positive term against the indexed searchTerms field', () => {
		const filter = buildImageSearchFilter('cat portrait');

		expect(filter.$and).toEqual([{ searchTerms: 'cat' }, { searchTerms: 'portrait' }]);
		expect(filter.$nor).toBeUndefined();
	});

	it('normalizes separators before matching', () => {
		expect(buildImageSearchFilter('long_hair')).toEqual({
			$and: [{ searchTerms: 'long hair' }]
		});
	});

	it('excludes negative terms from tags and prompts', () => {
		const filter = buildImageSearchFilter('cat -dog');
		expect(filter.$and).toEqual([{ searchTerms: 'cat' }]);
		expect(filter.$nor).toEqual([{ searchTerms: 'dog' }]);
	});

	it('keeps legacy notag exclusions as tag-only clauses', () => {
		const filter = buildImageSearchFilter('cat', 'dog');
		expect(filter.$and).toEqual([{ searchTerms: 'cat' }]);
		const negative = filter.$nor as Array<Record<string, unknown>>;
		expect(negative).toHaveLength(1);
		expect(Object.keys(negative[0])).toEqual(['tags']);
	});

	it('returns an empty filter for an empty query', () => {
		expect(buildImageSearchFilter('', '')).toEqual({});
	});

	it('builds from pre-parsed include/exclude arrays', () => {
		const filter = buildImageFilter(['cat'], ['dog']);
		expect(filter.$and).toEqual([{ searchTerms: 'cat' }]);
		expect(filter.$nor).toEqual([{ searchTerms: 'dog' }]);
	});
});
