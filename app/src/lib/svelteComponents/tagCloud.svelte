<script lang="ts">
	import { improvSearch } from '$lib/stores/searchStore';

	export interface TagCloudItem {
		tag: string;
		count: number;
	}

	let {
		tags = [],
		emptyMessage = 'No tags yet.'
	}: {
		tags?: TagCloudItem[];
		emptyMessage?: string;
	} = $props();

	const stats = $derived(
		tags.reduce(
			(acc, item) => ({
				min: Math.min(acc.min, item.count),
				max: Math.max(acc.max, item.count)
			}),
			{ min: Infinity, max: 0 }
		)
	);

	function fontSize(count: number): string {
		if (!Number.isFinite(stats.min) || stats.max <= stats.min) return '1.25rem';
		const ratio =
			(Math.log(count + 1) - Math.log(stats.min + 1)) /
			(Math.log(stats.max + 1) - Math.log(stats.min + 1));
		return `${(0.95 + ratio * 1.75).toFixed(2)}rem`;
	}

	function queryFor(tag: string): string {
		// Quote terms containing whitespace so the parser keeps them as one phrase.
		return /\s/.test(tag) ? `"${tag}"` : tag;
	}

	function hrefFor(tag: string): string {
		return `/posts?search=${encodeURIComponent(queryFor(tag))}`;
	}

	function handleTagClick(event: MouseEvent, tag: string) {
		// Let middle-click / cmd-click open a new tab without clobbering this tab's search.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		improvSearch.set(queryFor(tag));
	}

	function countLabel(count: number): string {
		return `${count} image${count === 1 ? '' : 's'}`;
	}
</script>

{#if tags.length === 0}
	<p class="empty">{emptyMessage}</p>
{:else}
	<div class="tag-cloud">
		{#each tags as item (item.tag)}
			<a
				class="chip"
				href={hrefFor(item.tag)}
				style:font-size={fontSize(item.count)}
				title={`${item.tag} — ${countLabel(item.count)}`}
				aria-label={`${item.tag}: ${countLabel(item.count)}`}
				onclick={(event) => handleTagClick(event, item.tag)}
			>
				{item.tag}
				<span class="countBubble" aria-hidden="true">{countLabel(item.count)}</span>
			</a>
		{/each}
	</div>
{/if}

<style>
	.tag-cloud {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: center;
		gap: 10px 14px;
		max-width: 900px;
		margin: 0 auto;
		padding: 20px;
	}

	.chip {
		position: relative;
		display: inline-flex;
		align-items: center;
		background: var(--bg-input);
		color: var(--text-primary);
		border: 1px solid var(--border-color);
		border-radius: 8px;
		padding: 0.18em 0.55em;
		line-height: 1.25;
		font-family: 'Montserrat', sans-serif;
		font-weight: 600;
		text-decoration: none;
		transition:
			background-color 0.2s ease,
			color 0.2s ease,
			transform 0.15s ease;
	}

	.chip:hover,
	.chip:focus-visible {
		background: var(--button-primary);
		color: var(--button-text);
		transform: translateY(-2px) scale(1.03);
		outline: none;
	}

	.chip:focus-visible {
		box-shadow: 0 0 0 2px var(--text-accent, #4c9aff);
	}

	.countBubble {
		position: absolute;
		left: 50%;
		bottom: calc(100% + 6px);
		transform: translate(-50%, 4px);
		padding: 3px 8px;
		border-radius: 6px;
		background: var(--bg-card, #1a1a1a);
		color: var(--text-primary, #eee);
		border: 1px solid var(--border-color, #333);
		font-size: 0.7rem;
		font-weight: 500;
		line-height: 1.2;
		white-space: nowrap;
		pointer-events: none;
		opacity: 0;
		transition:
			opacity 0.12s ease,
			transform 0.12s ease;
		z-index: 2;
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
	}

	.chip:hover .countBubble,
	.chip:focus-visible .countBubble {
		opacity: 1;
		transform: translate(-50%, 0);
	}

	@media (hover: none) {
		/* Touch has no hover: reveal the count when the chip is tapped/focused. */
		.chip:active .countBubble,
		.chip:focus .countBubble {
			opacity: 1;
			transform: translate(-50%, 0);
		}
	}

	.empty {
		color: var(--text-secondary);
		text-align: center;
		font-family: 'Montserrat', sans-serif;
		margin-top: 40px;
	}
</style>
