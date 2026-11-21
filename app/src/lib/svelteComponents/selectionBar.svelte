<script lang="ts">
	let {
		count = 0,
		flaggedCount = 0,
		busy = false,
		undoCount = 0,
		ondelete,
		ondeleteflagged,
		onclear,
		onundo
	}: {
		count?: number;
		flaggedCount?: number;
		busy?: boolean;
		undoCount?: number;
		ondelete?: () => void;
		ondeleteflagged?: () => void;
		onclear?: () => void;
		onundo?: () => void;
	} = $props();

	// Flags alone are enough to show the bar: `X` marks without selecting, so a
	// triage pass must not leave the delete action invisible.
	let visible = $derived(count > 0 || flaggedCount > 0 || undoCount > 0);
</script>

{#if visible}
	<div class="bar" role="region" aria-label="Selection actions">
		{#if count > 0}
			<span class="count" aria-live="polite">
				{count} selected{flaggedCount > 0 ? ` · ${flaggedCount} flagged` : ''}
			</span>
			<button type="button" class="delete" onclick={ondelete} disabled={busy}>
				{busy ? 'Deleting…' : `Delete ${count}`}
			</button>
			<button type="button" class="clear" onclick={onclear} disabled={busy}>Clear</button>
		{:else if flaggedCount > 0}
			<span class="count" aria-live="polite">{flaggedCount} flagged</span>
		{/if}

		{#if flaggedCount > 0}
			<button type="button" class="delete" onclick={ondeleteflagged} disabled={busy}>
				{busy ? 'Deleting…' : `Delete ${flaggedCount} flagged`}
			</button>
		{/if}

		{#if undoCount > 0}
			<span class="undoText">Deleted {undoCount}</span>
			<button type="button" class="undo" onclick={onundo} disabled={busy}>Undo</button>
		{/if}
	</div>
{/if}

<style>
	.bar {
		position: sticky;
		bottom: 0;
		z-index: 30;
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		margin-top: 8px;
		border-top: 1px solid var(--border-color, #333);
		background: color-mix(in srgb, var(--bg-secondary, #111) 92%, transparent);
		backdrop-filter: blur(6px);
		font-family: 'Montserrat', sans-serif;
		font-size: 0.85rem;
		color: var(--text-primary, #eee);
	}

	.count {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	button {
		font-family: inherit;
		font-size: 0.85rem;
		padding: 6px 12px;
		border-radius: 4px;
		border: 1px solid var(--border-color, #333);
		background: var(--bg-card, #1a1a1a);
		color: var(--text-primary, #eee);
		cursor: pointer;
	}

	button:disabled {
		opacity: 0.55;
		cursor: default;
	}

	button:focus-visible {
		outline: 2px solid var(--text-accent, #4c9aff);
		outline-offset: 2px;
	}

	.delete {
		background: #d9534f;
		border-color: #d9534f;
		color: #fff;
		font-weight: 600;
	}

	.undo {
		background: var(--text-accent, #4c9aff);
		border-color: var(--text-accent, #4c9aff);
		color: #fff;
		font-weight: 600;
	}

	.undoText {
		flex: 1;
	}

	@media (pointer: coarse) {
		button {
			min-height: 44px;
			padding: 8px 14px;
		}
	}
</style>
