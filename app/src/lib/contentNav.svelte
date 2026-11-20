<script lang="ts">
	import { browser } from '$app/environment';

	let {
		prevId = '',
		nextId = '',
		contentName = '',
		baseUrl = '/',
		queryParams = {}
	}: {
		prevId?: string;
		nextId?: string;
		contentName?: string;
		baseUrl?: string;
		queryParams?: Record<string, string>;
	} = $props();

	let prevUrl = $state('');
	let nextUrl = $state('');

	function buildUrl(contentId: string) {
		if (!browser) return '';
		const url = new URL(baseUrl + contentId, window.location.origin);

		// Preserve the current query string (len, search scope, any filters) so
		// next/prev browsing stays within the active listing context and the
		// return page can keep the user's position in the sort display.
		for (const [key, value] of new URLSearchParams(window.location.search)) {
			url.searchParams.set(key, value);
		}

		for (const [key, value] of Object.entries(queryParams)) {
			url.searchParams.set(key, value);
		}
		return url.toString();
	}

	$effect(() => {
		prevUrl = buildUrl(prevId);
		nextUrl = buildUrl(nextId);
	});
</script>

<div class="pagination">
	<a href={prevId ? prevUrl : null} class="pagination-item" id="prev" data-sveltekit-noscroll
		>&lt&lt&lt</a
	>
	<span id="contentName" title={contentName}>{contentName}</span>
	<a href={nextId ? nextUrl : null} class="pagination-item right" id="next" data-sveltekit-noscroll
		>&gt&gt&gt</a
	>
</div>

<style>
	.pagination {
		margin: 12px 0px;
		width: 100%;
		min-width: 0;
		display: flex;
		gap: 4px;
		justify-content: space-between;
		align-items: center;
	}

	.pagination-item {
		flex: 0 0 auto;
		width: 54px;
		font-size: 2rem;
		line-height: 1.2;
		text-decoration: none;
		margin: 0.2em;
		color: var(--text-secondary, #808080);
	}

	.right {
		text-align: right;
	}

	span {
		/* The filename must be allowed to shrink and ellipsize; without
		   min-width: 0 its min-content width pushes the next arrow off-screen. */
		flex: 1 1 auto;
		min-width: 0;
		font-family: 'Montserrat', sans-serif;
		font-size: 20px;
		margin: 5px 10px;
		color: var(--text-secondary, #5b5b5b);
		text-align: center;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	@media (max-width: 768px) {
		.pagination-item {
			width: 44px;
			font-size: 1.5rem;
			margin: 0.2em 0;
			overflow: hidden;
		}

		span {
			font-size: 0.95rem;
			margin: 5px 8px;
		}
	}
</style>
