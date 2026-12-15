import { describe, expect, it } from 'vitest';
import { parseSearchQuery, searchTermPattern, escapeRegex } from '$lib/searchQuery';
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
	it('matches each positive term against tags or positive prompts', () => {
		const filter = buildImageSearchFilter('cat portrait');

		expect(Array.isArray(filter.$and)).toBe(true);
		const clauses = filter.$and as Array<{ $or: Array<Record<string, unknown>> }>;
		expect(clauses).toHaveLength(2);
		for (const clause of clauses) {
			const keys = clause.$or.map((condition) => Object.keys(condition)[0]);
			expect(keys).toEqual(['tags', 'embPrompt.positive']);
		}
		expect(filter.$nor).toBeUndefined();
	});

	it('excludes negative terms from tags and prompts', () => {
		const filter = buildImageSearchFilter('cat -dog');
		expect(filter.$and).toHaveLength(1);
		expect(filter.$nor).toHaveLength(1);
		expect(JSON.stringify(filter.$nor)).toContain('embPrompt.positive');
	});

	it('keeps legacy notag exclusions as tag-only clauses', () => {
		const filter = buildImageSearchFilter('cat', 'dog');
		expect(filter.$and).toHaveLength(1);
		const negative = filter.$nor as Array<Record<string, unknown>>;
		expect(negative).toHaveLength(1);
		expect(Object.keys(negative[0])).toEqual(['tags']);
	});

	it('returns an empty filter for an empty query', () => {
		expect(buildImageSearchFilter('', '')).toEqual({});
	});

	it('builds from pre-parsed include/exclude arrays', () => {
		const filter = buildImageFilter(['cat'], ['dog']);
		expect(filter.$and).toHaveLength(1);
		expect(filter.$nor).toHaveLength(1);
	});
});
