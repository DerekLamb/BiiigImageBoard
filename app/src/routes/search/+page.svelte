<script lang="ts">
	import Image from '$lib/image.svelte';
	import EmbeddingModelSelect from '$lib/svelteComponents/embeddingModelSelect.svelte';
	import { embeddingModelKey, embeddingQuery } from '$lib/stores/embeddingStore';
	import { get } from 'svelte/store';
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';

	interface SearchImage {
		_id: string;
		uploadDate: string;
		originalName?: string;
		thumbnailPath?: string;
		imagePath: string;
	}

	interface SearchResult {
		imageId: string;
		score: number;
		image: SearchImage;
	}

	const PAGE_SIZE = 24;

	let query = $state('');
	let submitted = $state('');
	let searchSeq = $state(0);
	let results = $state<SearchResult[]>([]);
	let loading = $state(false);
	let loadingMore = $state(false);
	let error = $state('');
	let hasMore = $state(false);

	async function fetchResults(key: string, text: string, offset: number, append: boolean) {
		if (append) {
			loadingMore = true;
		} else {
			loading = true;
			results = [];
			hasMore = false;
		}
		error = '';

		try {
			const response = await fetch(
				`/api/search/semantic?${embeddingQuery(key, { q: text, limit: PAGE_SIZE, offset })}`
			);
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(body?.error ?? `Search failed (HTTP ${response.status}).`);
			}
			const batch: SearchResult[] = Array.isArray(body.results) ? body.results : [];
			results = append ? [...results, ...batch] : batch;
			hasMore = batch.length === PAGE_SIZE;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Search failed.';
			if (!append) {
				results = [];
				hasMore = false;
			}
		} finally {
			loading = false;
			loadingMore = false;
		}
	}

	function onSubmit(event: SubmitEvent) {
		event.preventDefault();
		const text = query.trim();
		if (!text) {
			submitted = '';
			results = [];
			error = '';
			hasMore = false;
			return;
		}
		submitted = text;
		searchSeq += 1;
		// Keep the URL shareable: /search?q=... can be bookmarked or sent.
		const url = new URL(page.url);
		url.searchParams.set('q', text);
		void goto(url.toString(), { replaceState: true, keepFocus: true, noScroll: true });
	}

	// Deep link: /search?q=... prefills the box and runs the search on load.
	onMount(() => {
		const initial = page.url.searchParams.get('q')?.trim() ?? '';
		if (initial) {
			query = initial;
			submitted = initial;
		}
	});

	// `searchSeq` and `submitted` are read so a submit or a model change re-runs
	// the query; the model selector resolves `$embeddingModelKey` asynchronously.
	$effect(() => {
		void searchSeq;
		const key = $embeddingModelKey;
		const text = submitted;
		if (!key || !text) return;
		void fetchResults(key, text, 0, false);
	});

	function loadMore() {
		const key = get(embeddingModelKey);
		if (!key || !submitted || loadingMore) return;
		void fetchResults(key, submitted, results.length, true);
	}
</script>

<div class="searchPage">
	<header class="searchHeader">
		<div>
			<h2>Search</h2>
			<p>Describe what you are looking for; results are ranked by embedding similarity.</p>
		</div>
		<EmbeddingModelSelect />
	</header>

	<form class="searchForm" onsubmit={onSubmit}>
		<input
			type="search"
			name="q"
			placeholder="a lighthouse at night"
			bind:value={query}
			aria-label="Semantic search query"
		/>
		<button type="submit" disabled={loading}>Search</button>
	</form>

	{#if loading}
		<p class="searchMessage">Searching…</p>
	{:else if error}
		<p class="searchMessage error">{error}</p>
	{:else if submitted && results.length === 0}
		<p class="searchMessage">No results for “{submitted}”.</p>
	{:else if results.length > 0}
		<p class="searchCount">
			{results.length} result{results.length === 1 ? '' : 's'} for “{submitted}”
		</p>
		<div class="searchGrid">
			{#each results as result (result.imageId)}
				<div class="searchCard">
					<Image
						src={result.image?.thumbnailPath
							? `/${result.image.thumbnailPath}`
							: `/${result.image?.imagePath}`}
						mainLink="/posts/{result.image?.uploadDate}"
						alt={result.image?.originalName ?? 'Search result'}
						thumbnail={true}
						lazy={true}
					/>
					<span class="searchScore" title="cosine similarity">{result.score.toFixed(3)}</span>
				</div>
			{/each}
		</div>
		{#if hasMore}
			<div class="loadMoreRow">
				<button type="button" onclick={loadMore} disabled={loadingMore}>
					{loadingMore ? 'Loading…' : 'Load more'}
				</button>
			</div>
		{/if}
	{/if}
</div>

<style>
	.searchPage {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 0 1rem 40px;
		font-family: 'Montserrat', sans-serif;
		color: var(--text-primary);
	}

	.searchHeader {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: 12px;
	}

	.searchHeader h2 {
		margin: 0;
		font-family: 'Montserrat', sans-serif;
	}

	.searchHeader p {
		margin: 4px 0 0;
		font-size: 0.85rem;
		color: var(--text-secondary);
	}

	.searchForm {
		display: flex;
		gap: 8px;
	}

	.searchForm input {
		flex: 1 1 auto;
		background: var(--bg-input);
		color: var(--text-primary);
		border: 1px solid var(--border-color);
		border-radius: 25px;
		padding: 10px 16px;
		font-family: inherit;
		font-size: 0.95rem;
	}

	.searchForm button,
	.loadMoreRow button {
		background: var(--button-bg);
		color: var(--button-text);
		border: none;
		border-radius: 25px;
		padding: 10px 18px;
		font-family: inherit;
		font-size: 0.85rem;
		cursor: pointer;
	}

	.searchForm button:disabled,
	.loadMoreRow button:disabled {
		opacity: 0.6;
		cursor: default;
	}

	.searchMessage {
		margin: 0;
		font-size: 0.9rem;
		color: var(--text-secondary);
	}

	.searchMessage.error {
		color: #dc3545;
	}

	.searchCount {
		margin: 0;
		font-size: 0.8rem;
		color: var(--text-secondary);
	}

	.searchGrid {
		display: grid;
		gap: 5px;
		grid-template-columns: repeat(auto-fit, minmax(min(42vw, 200px), 1fr));
	}

	.searchCard {
		position: relative;
		overflow: hidden;
		border-radius: 4px;
	}

	.searchScore {
		position: absolute;
		right: 4px;
		bottom: 4px;
		padding: 1px 6px;
		border-radius: 10px;
		background: rgba(0, 0, 0, 0.65);
		color: #fff;
		font-size: 0.7rem;
	}

	.loadMoreRow {
		display: flex;
		justify-content: center;
		padding-top: 8px;
	}
</style>
