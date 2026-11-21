<script lang="ts">
	interface PanelImage {
		_id: string;
		originalName?: string;
		type?: string;
		imagePath: string;
		sizeBytes?: number | null;
	}

	let {
		image,
		hasPrev = false,
		hasNext = false,
		onclose,
		onprev,
		onnext
	}: {
		image: PanelImage | null;
		hasPrev?: boolean;
		hasNext?: boolean;
		onclose?: () => void;
		onprev?: () => void;
		onnext?: () => void;
	} = $props();

	/** Fit by default; 100% makes the media area scroll instead of the page. */
	let actual = $state(false);
	let loaded = $state(false);

	// Reset the per-image state when the panel switches to a different image.
	let lastId = $state<string | null>(null);
	$effect(() => {
		if (image?._id !== lastId) {
			lastId = image?._id ?? null;
			loaded = false;
			actual = false;
		}
	});

	function url(path: string | undefined): string {
		if (!path) return '';
		return path.startsWith('/') ? path : '/' + path;
	}
</script>

{#if image}
	<!-- Desktop: side panel in the page flow. Mobile: floating window. -->
	<aside class="panel" aria-label="Image preview">
		<header class="head">
			<span class="title" title={image.originalName ?? ''}>{image.originalName ?? 'untitled'}</span>
			<button type="button" class="close" onclick={onclose} aria-label="Close preview">✕</button>
		</header>

		<div class="stage" class:actual>
			{#if image.type === 'video'}
				<!-- svelte-ignore a11y_media_has_caption — review tool, uploads carry no caption tracks -->
				<video src={url(image.imagePath)} controls class="media" class:hidden={!loaded}
					onloadeddata={() => (loaded = true)}></video>
			{:else}
				<img
					src={url(image.imagePath)}
					alt={image.originalName ?? ''}
					class="media"
					class:hidden={!loaded}
					onload={() => (loaded = true)}
				/>
			{/if}
			{#if !loaded}<span class="loading">Loading…</span>{/if}
		</div>

		<footer class="foot">
			<button type="button" onclick={onprev} disabled={!hasPrev} aria-label="Previous image"
				>←</button
			>
			<button type="button" onclick={onnext} disabled={!hasNext} aria-label="Next image">→</button>
			{#if image.type !== 'video'}
				<button type="button" aria-pressed={actual} onclick={() => (actual = !actual)}>
					{actual ? 'Fit' : '100%'}
				</button>
			{/if}
			<a href={url(image.imagePath)} target="_blank" rel="noopener noreferrer">Open original</a>
		</footer>
	</aside>
{/if}

<style>
	.panel {
		display: flex;
		flex-direction: column;
		min-height: 0;
		background: var(--bg-card, #1a1a1a);
		border: 1px solid var(--border-color, #333);
		border-radius: 8px;
		overflow: hidden;
	}

	.head {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 8px;
		border-bottom: 1px solid var(--border-color, #333);
		font-family: 'Montserrat', sans-serif;
		font-size: 0.8rem;
	}

	.title {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--text-primary, #eee);
	}

	.close {
		flex: 0 0 auto;
		width: 28px;
		height: 28px;
		border-radius: 4px;
		border: 1px solid var(--border-color, #333);
		background: transparent;
		color: var(--text-primary, #eee);
		cursor: pointer;
	}

	.stage {
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		overflow: hidden;
		background: #0d0d0d;
	}

	/* 100%: the stage becomes the scroll surface. */
	.stage.actual {
		align-items: flex-start;
		justify-content: flex-start;
		overflow: auto;
		overscroll-behavior: contain;
		scrollbar-gutter: stable;
	}

	.media {
		max-width: 100%;
		max-height: 100%;
		width: auto;
		height: auto;
		object-fit: contain;
		display: block;
	}

	.stage.actual .media {
		max-width: none;
		max-height: none;
	}

	.media.hidden {
		opacity: 0;
	}

	.loading {
		position: absolute;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.8rem;
		color: var(--text-secondary, #9a9a9a);
	}

	.foot {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 6px 8px;
		border-top: 1px solid var(--border-color, #333);
		font-family: 'Montserrat', sans-serif;
		font-size: 0.78rem;
	}

	.foot button,
	.foot a {
		padding: 4px 10px;
		border-radius: 4px;
		border: 1px solid var(--border-color, #333);
		background: transparent;
		color: var(--text-primary, #eee);
		text-decoration: none;
		cursor: pointer;
		font-family: inherit;
		font-size: inherit;
	}

	.foot button:disabled {
		opacity: 0.45;
		cursor: default;
	}

	.foot a {
		margin-left: auto;
	}

	@media (max-width: 1023px) {
		/* Floating window: overlays the grid, always closable. Sits above the
		   sticky nav (z-index 1000) so the close button is never buried. */
		.panel {
			position: fixed;
			z-index: 1100;
			inset: 12px;
			box-shadow: 0 12px 40px rgba(0, 0, 0, 0.55);
		}

		.foot button,
		.foot a {
			min-height: 40px;
			display: inline-flex;
			align-items: center;
		}
	}

	@media (pointer: coarse) {
		.close {
			width: 40px;
			height: 40px;
		}
	}
</style>
