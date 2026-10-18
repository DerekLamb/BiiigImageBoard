<script lang="ts">
	import Image from '$lib/image.svelte';
	import EmbeddingModelSelect from './embeddingModelSelect.svelte';
	import { embeddingModelKey, embeddingQuery } from '$lib/stores/embeddingStore';

	interface Props {
		imageId: string;
		limit?: number;
	}

	let { imageId, limit = 12 }: Props = $props();

	interface SimilarImage {
		_id: string;
		uploadDate: string;
		originalName?: string;
		thumbnailPath?: string;
		imagePath: string;
	}

	interface SimilarResult {
		imageId: string;
		score: number;
		image: SimilarImage;
	}

	let results = $state<SimilarResult[]>([]);
	let loading = $state(false);
	let error = $state('');

	async function load(modelKey: string, id: string) {
		loading = true;
		error = '';
		try {
			const response = await fetch(
				`/api/images/${encodeURIComponent(id)}/similar?${embeddingQuery(modelKey, { limit })}`
			);
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				throw new Error(
					body?.error ??
						(response.status === 401
							? 'Your session expired — please log in again.'
							: `Could not load similar images (HTTP ${response.status}).`)
				);
			}
			results = Array.isArray(body.results) ? body.results : [];
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not load similar images.';
			results = [];
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		const key = $embeddingModelKey;
		const id = imageId;
		if (!key || !id) return;
		void load(key, id);
	});
</script>

<section class="similarPanel" aria-label="Similar images">
	<div class="similarHeader">
		<h3>Similar images</h3>
		<EmbeddingModelSelect label="Model" />
	</div>

	{#if loading}
		<p class="similarMessage">Finding similar images…</p>
	{:else if error}
		<p class="similarMessage error">{error}</p>
	{:else if results.length === 0}
		<p class="similarMessage">
			No similar images yet — this post may not be embedded for the selected model.
		</p>
	{:else}
		<div class="similarStrip">
			{#each results as result (result.imageId)}
				<div class="similarCard">
					<Image
						src={result.image?.thumbnailPath
							? `/${result.image.thumbnailPath}`
							: `/${result.image?.imagePath}`}
						mainLink="/posts/{result.image?.uploadDate}"
						alt={result.image?.originalName ?? 'Similar image'}
						thumbnail={true}
						lazy={true}
					/>
					<span class="similarScore" title="cosine similarity">{result.score.toFixed(3)}</span>
				</div>
			{/each}
		</div>
	{/if}
</section>

<style>
	.similarPanel {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding: 12px;
		background: var(--bg-card);
		border: 1px solid var(--border-color);
		border-radius: 8px;
		font-family: 'Montserrat', sans-serif;
	}

	.similarHeader {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
	}

	.similarHeader h3 {
		margin: 0;
		font-size: 1rem;
		color: var(--text-primary);
	}

	.similarMessage {
		margin: 0;
		font-size: 0.85rem;
		color: var(--text-secondary);
	}

	.similarMessage.error {
		color: #dc3545;
	}

	.similarStrip {
		display: flex;
		gap: 8px;
		overflow-x: auto;
		padding-bottom: 4px;
	}

	.similarCard {
		position: relative;
		flex: 0 0 auto;
		width: 120px;
		height: 120px;
		overflow: hidden;
		border-radius: 6px;
	}

	.similarScore {
		position: absolute;
		right: 4px;
		bottom: 4px;
		padding: 1px 5px;
		border-radius: 10px;
		background: rgba(0, 0, 0, 0.65);
		color: #fff;
		font-size: 0.65rem;
		letter-spacing: 0.02em;
	}

	@media (max-width: 600px) {
		.similarCard {
			width: 96px;
			height: 96px;
		}
	}
</style>
