<script lang="ts">
	import EmbeddingMap from '$lib/svelteComponents/embeddingMap.svelte';
	import EmbeddingModelSelect from '$lib/svelteComponents/embeddingModelSelect.svelte';
	import { embeddingModelKey } from '$lib/stores/embeddingStore';
</script>

<div class="mapPage">
	<header class="mapHeader">
		<div>
			<h2>Map</h2>
			<p>
				Every embedded image projected into 2D. Scroll to zoom, drag to pan, click a point to open
				its post.
			</p>
		</div>
		<EmbeddingModelSelect />
	</header>

	<EmbeddingMap modelKey={$embeddingModelKey} />
</div>

<style>
	.mapPage {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 0 1rem 40px;
		font-family: 'Montserrat', sans-serif;
		color: var(--text-primary);
	}

	.mapHeader {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: 12px;
	}

	.mapHeader h2 {
		margin: 0;
		font-family: 'Montserrat', sans-serif;
	}

	.mapHeader p {
		margin: 4px 0 0;
		font-size: 0.85rem;
		color: var(--text-secondary);
	}
</style>
