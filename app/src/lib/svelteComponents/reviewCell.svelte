<script lang="ts">
	import type { ReviewFlag } from '$lib/stores/reviewSelection.svelte.ts';

	interface ReviewCellImage {
		_id: string;
		originalName?: string;
		type?: string;
		imagePath: string;
		thumbnailPath?: string;
		previewPath?: string;
		sizeBytes?: number | null;
	}

	let {
		image,
		selected = false,
		flag = null,
		focused = false
	}: {
		image: ReviewCellImage;
		selected?: boolean;
		flag?: ReviewFlag | null;
		focused?: boolean;
	} = $props();

	function url(path: string | undefined): string {
		if (!path) return '';
		return path.startsWith('/') ? path : '/' + path;
	}

	// The preview is an upgrade over the thumbnail: both are in the DOM, the
	// thumbnail paints first and the preview fades in on top once it loads.
	// `loading="lazy"` means the browser only fetches the preview for cells near
	// the viewport, so a 200-cell page does not request 200 previews at once.
	let previewLoaded = $state(false);
	let previewFailed = $state(false);
	let showPreview = $derived(Boolean(image.previewPath) && !previewFailed);

	function formatSize(bytes: number | null | undefined): string {
		if (bytes == null) return '';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}
</script>

<div
	class="cell"
	class:selected
	class:flagged={flag !== null}
	class:pick={flag === 'pick'}
	class:reject={flag === 'reject'}
	class:preview-ready={previewLoaded}
	data-id={image._id}
	role="gridcell"
	aria-selected={selected}
	tabindex={focused ? 0 : -1}
>
	<div class="frame">
		{#if image.thumbnailPath}
			<img
				class="thumb"
				src={url(image.thumbnailPath)}
				alt={image.originalName ?? ''}
				loading="lazy"
				decoding="async"
				draggable="false"
			/>
		{/if}
		{#if showPreview}
			<img
				class="preview"
				class:loaded={previewLoaded}
				src={url(image.previewPath)}
				alt=""
				aria-hidden="true"
				loading="lazy"
				decoding="async"
				draggable="false"
				onload={() => (previewLoaded = true)}
				onerror={() => (previewFailed = true)}
			/>
		{/if}
		{#if image.type === 'video'}
			<span class="videoBadge" aria-hidden="true">▶</span>
		{/if}
		{#if flag === 'reject'}
			<span class="flagBadge reject" aria-label="Marked reject">✕</span>
		{:else if flag === 'pick'}
			<span class="flagBadge pick" aria-label="Marked pick">✓</span>
		{/if}
		<span class="check" aria-hidden="true">{selected ? '✓' : ''}</span>
	</div>

	<div class="meta">
		<span class="name" title={image.originalName ?? ''}>{image.originalName ?? 'untitled'}</span>
		<span class="size">{formatSize(image.sizeBytes)}</span>
	</div>
</div>

<style>
	.cell {
		position: relative;
		display: flex;
		flex-direction: column;
		background: var(--bg-card, #1a1a1a);
		border: 2px solid transparent;
		border-radius: 6px;
		overflow: hidden;
		cursor: pointer;
		user-select: none;
		-webkit-user-select: none;
		transition:
			border-color 0.12s ease,
			background-color 0.12s ease;
	}

	.cell:hover {
		border-color: var(--border-color, #333);
	}

	.cell:focus-visible {
		outline: 2px solid var(--text-accent, #4c9aff);
		outline-offset: 2px;
	}

	.cell.selected {
		border-color: var(--text-accent, #4c9aff);
		background: color-mix(in srgb, var(--text-accent, #4c9aff) 12%, var(--bg-card, #1a1a1a));
	}

	.cell.reject {
		border-color: #d9534f;
	}

	.cell.pick {
		border-color: #3fa34d;
	}

	.frame {
		position: relative;
		aspect-ratio: 4 / 3;
		width: 100%;
		overflow: hidden;
		background: #0d0d0d;
	}

	.frame img {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: contain;
		display: block;
	}

	/* The thumbnail stays visible until the preview has actually painted. */
	.preview {
		opacity: 0;
		transition: opacity 0.18s ease;
	}

	.preview.loaded {
		opacity: 1;
	}

	.cell.preview-ready .thumb {
		opacity: 0;
	}

	.thumb {
		transition: opacity 0.18s ease;
	}

	.videoBadge {
		position: absolute;
		left: 6px;
		bottom: 6px;
		font-size: 0.75rem;
		color: #fff;
		background: rgba(0, 0, 0, 0.6);
		border-radius: 3px;
		padding: 1px 5px;
	}

	.flagBadge {
		position: absolute;
		top: 6px;
		left: 6px;
		width: 20px;
		height: 20px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		font-size: 0.75rem;
		font-weight: 700;
		color: #fff;
	}

	.flagBadge.reject {
		background: #d9534f;
	}

	.flagBadge.pick {
		background: #3fa34d;
	}

	/* Selection tick: always in the DOM so the cell does not shift. */
	.check {
		position: absolute;
		top: 6px;
		right: 6px;
		width: 20px;
		height: 20px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		border: 1px solid rgba(255, 255, 255, 0.45);
		background: rgba(0, 0, 0, 0.35);
		color: #fff;
		font-size: 0.7rem;
		font-weight: 700;
	}

	.cell.selected .check {
		background: var(--text-accent, #4c9aff);
		border-color: var(--text-accent, #4c9aff);
	}

	.meta {
		display: flex;
		align-items: baseline;
		gap: 6px;
		padding: 4px 6px;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.68rem;
		line-height: 1.2;
		color: var(--text-secondary, #9a9a9a);
	}

	.name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.size {
		flex: 0 0 auto;
		font-variant-numeric: tabular-nums;
	}

	@media (pointer: coarse) {
		/* Touch targets stay comfortable without shrinking the thumbnail. */
		.cell {
			border-width: 2px;
		}
	}
</style>
