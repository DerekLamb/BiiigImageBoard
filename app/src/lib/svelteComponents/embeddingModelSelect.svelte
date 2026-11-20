<script lang="ts">
	import { get } from 'svelte/store';
	import { onMount } from 'svelte';
	import { embeddingModelKey, FALLBACK_MODEL_KEY } from '$lib/stores/embeddingStore';

	interface ModelDescriptor {
		modelKey: string;
		dim: number;
		description?: string;
	}

	interface Props {
		label?: string;
	}

	let { label = 'Embedding model' }: Props = $props();

	let models = $state<ModelDescriptor[]>([]);
	let error = $state('');

	onMount(async () => {
		try {
			const response = await fetch('/api/embedding/models');
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			const body = await response.json();
			models = Array.isArray(body.models) ? body.models : [];
			if (models.length === 0) throw new Error('no models registered');

			// Keep the stored choice only while it is still a known model.
			const stored = get(embeddingModelKey);
			const known = models.some((model) => model.modelKey === stored);
			embeddingModelKey.set(known && stored ? stored : models[0].modelKey);
		} catch {
			error = 'Model list unavailable — using the default model.';
			embeddingModelKey.set(FALLBACK_MODEL_KEY);
		}
	});
</script>

<div class="modelSelectRow">
	<label class="modelSelect">
		<span class="modelSelectLabel">{label}</span>
		<select bind:value={$embeddingModelKey} disabled={models.length === 0} aria-label={label}>
			{#each models as model (model.modelKey)}
				<option value={model.modelKey}>{model.modelKey} · {model.dim}d</option>
			{/each}
		</select>
	</label>
	{#if error}
		<span class="modelSelectError">{error}</span>
	{/if}
</div>

<style>
	.modelSelectRow {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		min-width: 0;
		font-family: 'Montserrat', sans-serif;
	}

	.modelSelect {
		display: inline-flex;
		align-items: center;
		flex: 1 1 auto;
		gap: 8px;
		min-width: 0;
	}

	.modelSelectLabel {
		font-size: 0.75rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--text-secondary);
	}

	select {
		/* Long model keys set the select's intrinsic min-content width; without
		   min-width: 0 the row overflows narrow (mobile) panels. */
		flex: 1 1 auto;
		min-width: 0;
		width: 100%;
		background: var(--bg-input);
		color: var(--text-primary);
		border: 1px solid var(--border-color);
		border-radius: 6px;
		padding: 6px 10px;
		font-family: inherit;
		font-size: 0.85rem;
		max-width: 100%;
	}

	select:disabled {
		opacity: 0.6;
	}

	.modelSelectError {
		font-size: 0.75rem;
		color: #dc3545;
	}
</style>
