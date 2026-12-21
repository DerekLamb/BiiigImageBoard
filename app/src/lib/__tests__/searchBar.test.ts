import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';

// Regression test for the production 500 on /posts?search=... :
// the deep-link sync called `$improvSearch.set(...)`, i.e. `.set` on the
// store's *value* (a string), which throws during SSR whenever the URL
// carries a search term. The store object itself must be used.
// searchStore touches localStorage at import time; provide a stub when the
// test environment does not expose one.
vi.hoisted(() => {
	if (typeof globalThis.localStorage === 'undefined') {
		Object.defineProperty(globalThis, 'localStorage', {
			value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
			configurable: true
		});
	}
});

const state = vi.hoisted(() => ({ url: 'https://example.com/posts' }));

vi.mock('$app/stores', () => ({
	page: {
		subscribe(run: (value: unknown) => void) {
			run({ url: new URL(state.url) });
			return () => {};
		}
	}
}));

import SearchBar from '$lib/searchBar.svelte';

describe('searchBar deep-link sync', () => {
	it('renders with a search term in the URL without throwing', () => {
		state.url = 'https://example.com/posts?search=cat';
		const { container } = render(SearchBar);
		const input = container.querySelector('#searchQueryInput') as HTMLInputElement;
		expect(input.value).toBe('cat');
	});

	it('renders with no search term', () => {
		state.url = 'https://example.com/posts';
		expect(() => render(SearchBar)).not.toThrow();
	});
});