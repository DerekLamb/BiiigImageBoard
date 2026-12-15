<script lang="ts">
	import TagCloud from '$lib/svelteComponents/tagCloud.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<svelte:head>
	<title>Tags</title>
</svelte:head>

<div class="tagsPage">
	<h1>Tags</h1>
	<p class="subtitle">
		Sized by how many images carry the tag. Click a word to search it, hover for its current count.
	</p>

	<TagCloud tags={data.tags} emptyMessage="No tags yet — add tags from a post's detail page." />
</div>

<style>
	.tagsPage {
		padding: 0 1rem 40px;
	}

	h1 {
		color: var(--text-primary);
		font-family: 'Orbitron', sans-serif;
		margin-bottom: 6px;
	}

	.subtitle {
		margin: 0 0 14px;
		color: var(--text-secondary);
		font-family: 'Montserrat', sans-serif;
		font-size: 0.85rem;
	}

	@media (max-width: 768px) {
		.tagsPage {
			padding-top: 20px;
		}
	}
</style>
