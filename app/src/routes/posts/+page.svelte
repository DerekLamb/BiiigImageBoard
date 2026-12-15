<script lang="ts">
	import { improvImageSize, imageCount, improvSearch } from '$lib/stores/searchStore';
	import PageNav from '$lib/pageNav.svelte';
	import Image from '$lib/image.svelte';
	import TagSection from '$lib/tagSection.svelte';
	import SideBar from '$lib/sideBar.svelte';
	import SearchBar from '$lib/searchBar.svelte';
	import { page } from '$app/stores';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';

	/** @type {import('./$types').PageData} */

	/* 
    return {
        status: 200,
        images: images,
        pagination: {
            total: totalCount,
            pageCount: numPages,
            currentPage: pageNum,
            itemsPerPage: lengthNum
        },
        searchTerm: searchTerm,
        notag: notag
    }
        */

	export let data;

	let baseUrl: string = '/posts';
	const sizes = [110, 150, 200, 300, 350];
	const numImages = [24, 32, 48, 60, 72, 84, 96];

	const imageCountChange = () => {
		//TODO Bug here
		const numOfImages = (data.pagination.currentPage - 1) * data.pagination.itemsPerPage;
		const newPage = Math.floor(numOfImages / $imageCount) + 1;

		console.log(numOfImages);
		console.log(newPage);

		const url = new URL($page.url);
		url.searchParams.set('page', newPage.toString());
		url.searchParams.set('len', $imageCount.toString());
		console.log(url);
		goto(url);
	};

	// ?imageId= deep links (from the post return button) would re-anchor every
	// subsequent navigation to that image's page, because PageNav carries the
	// current query string along and the server prefers imageId. Once we've
	// landed, swap the URL to the computed page and drop imageId so normal
	// navigation works again. The page component remounts on every arrival,
	// so this runs once per deep-linked landing.
	onMount(() => {
		const url = $page.url;
		if (url.searchParams.has('imageId') && data.pagination) {
			const next = new URL(url);
			next.searchParams.set('page', data.pagination.currentPage.toString());
			next.searchParams.delete('imageId');
			void goto(next.toString(), { replaceState: true, keepFocus: true, noScroll: true });
		}
	});
</script>

<div class="midContainer">
	<SideBar>
		<SearchBar />
		<TagSection imageTags={[]} editable={false} />
	</SideBar>
	<div class="imageBrowser">
		<PageNav
			currentPage={data.pagination.currentPage}
			totalPages={data.pagination.pageCount}
			{baseUrl}
			length={$imageCount}
			ariaLabel="Top pagination"
		/>
		<a
			href="/review"
			class="reviewLink"
			title="Open the review grid to select and bulk-delete images">Review</a
		>
		<span>
			Size:
			<select bind:value={$improvImageSize}>
				{#each sizes as size}
					<option value={size}>{size}</option>
				{/each}
			</select>
		</span>
		<span>
			Length:
			<select bind:value={$imageCount} on:change={imageCountChange}>
				{#each numImages as num}
					<option value={num}>{num}</option>
				{/each}
			</select>
		</span>
		{#if data.searchTerm}
			<div class="searchSummary">
				<span>
					Searching <code>{data.searchTerm}</code> — terms stack (all required), prefix
					<code>-</code> to exclude, searches tags and positive prompts.
				</span>
				<a href="/posts" on:click={() => $improvSearch.set('')}>Clear</a>
			</div>
		{/if}
		<div
			class="imageGrid"
			style="grid-template-columns: repeat(auto-fit, minmax(min(42vw, {$improvImageSize}px), 1fr))"
		>
			{#each data.images ?? [] as image}
				<div class="imageBox">
					{#if image.thumbnailPath}
						<Image
							src="/{image.thumbnailPath}"
							mainLink="/posts/{image.uploadDate}?len={$imageCount}"
							fallbackSrc="/{image.imagePath}"
							lazy={true}
							alt={image.originalName}
							thumbnail={true}
						></Image>
					{:else}
						<Image
							src="/{image.imagePath}"
							mainLink="/posts/{image.uploadDate}?len={$imageCount}"
							lazy={true}
							alt={image.originalName}
						></Image>
					{/if}
				</div>
			{/each}
		</div>
		{#if (data.images?.length ?? 0) === 0}
			<p class="emptySearch">
				{data.searchTerm
					? `No images match “${data.searchTerm}”. Try fewer terms or remove a -exclusion.`
					: 'No images to show.'}
			</p>
		{/if}
		<PageNav
			currentPage={data.pagination.currentPage}
			totalPages={data.pagination.pageCount}
			{baseUrl}
			length={$imageCount}
			ariaLabel="Bottom pagination"
		/>
	</div>
	<div class="footerSpacer"></div>
</div>

<style>
	.midContainer {
		display: flex;
		flex-wrap: nowrap;
		height: 100%;
		align-self: stretch;
	}

	.footerSpacer {
		height: 30px;
	}

	@media (min-width: 960px) {
		.imageGrid {
			gap: 5px;
		}
	}

	.imageBrowser {
		display: flex;
		flex-wrap: wrap;
		flex-grow: 1;
		padding: 0px 1rem;
	}
	.imageGrid {
		display: grid;
		gap: 5px;
		width: 100%;
	}

	.imageBox {
		position: relative;
		width: 100%;
		overflow: hidden;
	}

	span {
		font-family: 'Montserrat', sans-serif;
		font-size: 0.8rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		margin: 5px 10px 5px 0;
		color: var(--text-secondary, #678c9e);
		align-self: center;
	}

	.reviewLink {
		font-family: 'Montserrat', sans-serif;
		font-size: 17px;
		margin: 5px 10px;
		color: #dc3545;
		text-decoration: none;
		font-weight: 600;
		border: 1px solid #dc3545;
		padding: 2px 12px;
		border-radius: 7px;
		transition: background 0.15s;
	}

	.reviewLink:hover {
		background: #dc3545;
		color: white;
	}

	.searchSummary {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		width: 100%;
		margin: 2px 0 8px;
		padding: 8px 12px;
		border-radius: 8px;
		background: var(--bg-card, #f8f9fa);
		border: 1px solid var(--border-color, #dee2e6);
		font-family: 'Montserrat', sans-serif;
		font-size: 0.78rem;
		color: var(--text-secondary, #495057);
	}

	.searchSummary span {
		flex: 1 1 220px;
		margin: 0;
		font-size: inherit;
		text-transform: none;
		letter-spacing: normal;
	}

	.searchSummary code {
		font-size: 0.78rem;
		background: var(--bg-input, #e9ecef);
		padding: 1px 5px;
		border-radius: 4px;
	}

	.searchSummary a {
		color: var(--text-accent, #4c9aff);
		font-weight: 600;
		text-decoration: none;
	}

	.emptySearch {
		width: 100%;
		padding: 30px 12px;
		text-align: center;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
		color: var(--text-secondary, #678c9e);
	}

	select {
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
		color: var(--text-primary, #345d7e);
		background-color: var(--bg-input, #f7d1d7);
		border: 1px solid var(--border-color, #e0e0e0);
		border-radius: 8px;
		padding: 5px 8px;
		margin-right: 12px;
		cursor: pointer;
		transition: border-color 0.15s;
	}

	select:hover {
		border-color: var(--text-accent, #7bafd4);
	}

	/* A6: single-row toolbar at <=768px (Review + SIZE + LENGTH) */
	@media (max-width: 768px) {
		.reviewLink {
			font-size: 14px;
			padding: 3px 10px;
			margin: 5px 6px 5px 0;
		}
		span {
			font-size: 0.7rem;
			margin: 5px 6px 5px 0;
			white-space: nowrap;
		}
		select {
			font-size: 0.8rem;
			padding: 4px 6px;
			margin-right: 8px;
		}
	}
</style>
