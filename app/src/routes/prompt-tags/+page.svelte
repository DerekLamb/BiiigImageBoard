<script lang="ts">
	import TagCloud from '$lib/svelteComponents/tagCloud.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<svelte:head>
	<title>Prompt Tags</title>
</svelte:head>

<div class="promptTagsPage">
	<h1>Prompt Tags</h1>
	<p class="subtitle">
		Positive prompt terms of one or two words between commas, sized by usage. Click a term to search
		it, hover for its current count.
	</p>

	<TagCloud
		tags={data.tags}
		emptyMessage="No positive prompt terms found — extract prompts from images first."
	/>
</div>

<style>
	.promptTagsPage {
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
		.promptTagsPage {
			padding-top: 20px;
		}
	}
</style>
