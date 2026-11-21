<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import type { PageData } from './$types';
	import SideBar from '$lib/sideBar.svelte';
	import SearchBar from '$lib/searchBar.svelte';
	import TagSection from '$lib/tagSection.svelte';
	import ReturnButton from '$lib/returnButton.svelte';
	import ReviewGrid from '$lib/svelteComponents/reviewGrid.svelte';
	import ReviewPanel from '$lib/svelteComponents/reviewPanel.svelte';
	import SelectionBar from '$lib/svelteComponents/selectionBar.svelte';
	import { reviewSelection } from '$lib/stores/reviewSelection.svelte.ts';

	let { data }: { data: PageData } = $props();

	// Seeded from the load, then kept in sync by the $effect below — the
	// initial-value capture is intentional.
	// svelte-ignore state_referenced_locally
	let images = $state(data.images);
	// svelte-ignore state_referenced_locally
	let currentPage = $state(data.page);
	// svelte-ignore state_referenced_locally
	let totalImages = $state(data.totalImages);
	let loadingMore = $state(false);
	let busy = $state(false);

	/** Ids removed by the last delete, so the bar can offer Undo. */
	let undoIds = $state<string[]>([]);
	let panelId = $state<string | null>(null);

	// The server load replaces the list on a filter change or an undo refresh.
	let lastFilter = '';
	$effect(() => {
		const filter = `${data.searchTerm}|${data.notag}`;
		if (filter !== lastFilter) {
			lastFilter = filter;
			// Selection must not survive a filter change — a hidden id would be
			// deletable without being visible.
			reviewSelection.clear();
			panelId = null;
		}
		images = data.images;
		currentPage = data.page;
		totalImages = data.totalImages;
	});

	const panelImage = $derived(images.find((image) => image._id === panelId) ?? null);
	const panelIndex = $derived(panelImage ? images.findIndex((image) => image._id === panelId) : -1);

	async function loadMore() {
		if (loadingMore || images.length >= totalImages) return;
		loadingMore = true;
		try {
			const params = new URLSearchParams();
			if (data.searchTerm) params.set('search', data.searchTerm);
			if (data.notag) params.set('notag', data.notag);
			params.set('page', String(currentPage + 1));
			const resp = await fetch(`/api/review/page?${params}`);
			const result = await resp.json();
			if (result.images?.length) {
				images = [...images, ...result.images];
				currentPage = result.page ?? currentPage + 1;
			}
		} catch (err) {
			console.error('Failed to load more images:', err);
		} finally {
			loadingMore = false;
		}
	}

	function onScroll(event: Event) {
		const el = event.currentTarget as HTMLElement;
		if (el.scrollTop + el.clientHeight >= el.scrollHeight - 400) void loadMore();
	}

	function openPanel(id: string) {
		panelId = id;
	}

	function closePanel() {
		panelId = null;
	}

	function stepPanel(delta: number) {
		const next = images[panelIndex + delta];
		if (next) panelId = next._id;
	}

	/**
	 * Instant delete: no dialog, an Undo affordance instead.
	 *
	 * `clearSelection` distinguishes the two gestures: deleting the current
	 * selection drops the whole selection, while deleting the flagged set leaves
	 * the remaining flags in place so a triage pass can continue.
	 */
	async function deleteIds(ids: string[], clearSelection: boolean) {
		if (ids.length === 0 || busy) return;

		busy = true;
		try {
			const resp = await fetch('/api/review/delete', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ imageIds: ids })
			});
			const result = await resp.json();
			if (!resp.ok) {
				console.error('Delete failed:', result?.error ?? result?.message);
				return;
			}

			const deleted = new Set<string>(
				(result.results ?? [])
					.filter((entry: { success: boolean }) => entry.success)
					.map((entry: { id: string }) => entry.id)
			);
			if (deleted.size === 0) return;

			images = images.filter((image) => !deleted.has(image._id));
			totalImages = Math.max(0, totalImages - deleted.size);
			if (panelId && deleted.has(panelId)) panelId = null;
			undoIds = [...deleted];
			if (clearSelection) reviewSelection.clear();
			else reviewSelection.retain(images.map((image) => image._id));
		} catch (err) {
			console.error('Delete error:', err);
		} finally {
			busy = false;
		}
	}

	function deleteSelected() {
		return deleteIds([...reviewSelection.ids], true);
	}

	/** Delete only the `X`-flagged rejects; other flags stay so triage continues. */
	function deleteFlagged() {
		return deleteIds(reviewSelection.flaggedIds(), false);
	}

	async function undoDelete() {
		if (undoIds.length === 0 || busy) return;
		busy = true;
		const ids = undoIds;
		try {
			const resp = await fetch('/api/review/restore', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ imageIds: ids })
			});
			if (resp.ok) {
				undoIds = [];
				// Refetch so restored images land in their server-side order.
				await invalidateAll();
			}
		} catch (err) {
			console.error('Restore error:', err);
		} finally {
			busy = false;
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && panelId) {
			closePanel();
		}
	}

	function formatCount() {
		return `${images.length} of ${totalImages}`;
	}
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="reviewContainer">
	<div class="sidebar">
		<SideBar itemCount={3}>
			<SearchBar />
			<TagSection imageTags={[]} editable={false} />
			<ReturnButton />
		</SideBar>
		<div class="navLinks">
			<a href="/posts" class="navLink">Back to Grid</a>
		</div>
	</div>

	<div class="mainArea">
		<div class="toolbar">
			<span class="position">{formatCount()}</span>
			<button
				type="button"
				class="toolBtn"
				onclick={() => reviewSelection.setAll(images.map((i) => i._id))}
			>
				Select all
			</button>
			<button type="button" class="toolBtn" onclick={() => reviewSelection.clear()}>Clear</button>
			{#if loadingMore}<span class="loading">Loading…</span>{/if}
		</div>

		<div class="content" class:hasPanel={Boolean(panelImage)}>
			<div class="gridScroll" data-scroll onscroll={onScroll}>
				{#if images.length === 0}
					<div class="emptyState">
						<p>No images to review.</p>
						<a href="/posts" class="navLink">Back to Grid</a>
					</div>
				{:else}
					<ReviewGrid {images} onopen={openPanel} ondelete={deleteSelected} />
				{/if}

				<SelectionBar
					count={reviewSelection.count}
					flaggedCount={reviewSelection.flaggedCount}
					{busy}
					undoCount={undoIds.length}
					ondelete={deleteSelected}
					ondeleteflagged={deleteFlagged}
					onclear={() => reviewSelection.clear()}
					onundo={undoDelete}
				/>
			</div>

			<ReviewPanel
				image={panelImage}
				hasPrev={panelIndex > 0}
				hasNext={panelIndex >= 0 && panelIndex < images.length - 1}
				onclose={closePanel}
				onprev={() => stepPanel(-1)}
				onnext={() => stepPanel(1)}
			/>
		</div>
	</div>
</div>

<style>
	.reviewContainer {
		display: flex;
		height: calc(100vh - var(--app-chrome));
		height: calc(100dvh - var(--app-chrome));
	}

	.sidebar {
		display: flex;
		flex-direction: column;
		flex-shrink: 0;
	}

	.navLinks {
		padding: 8px;
	}

	.navLink {
		color: #007bff;
		text-decoration: none;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
	}

	.navLink:hover {
		text-decoration: underline;
	}

	.mainArea {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		padding: 8px 16px;
		overflow: hidden;
	}

	.toolbar {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 8px 0;
		border-bottom: 1px solid var(--border-color, #dee2e6);
		flex-shrink: 0;
	}

	.position {
		flex: 1;
		min-width: 0;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.9rem;
		color: var(--text-secondary, #495057);
		white-space: nowrap;
	}

	.toolBtn {
		padding: 6px 12px;
		border: 1px solid var(--border-color, #ced4da);
		border-radius: 6px;
		background: var(--bg-card, #f8f9fa);
		color: var(--text-primary, #495057);
		cursor: pointer;
		font-family: 'Montserrat', sans-serif;
		font-size: 0.85rem;
	}

	.toolBtn:hover {
		background: var(--bg-input, #e9ecef);
	}

	.loading {
		font-family: 'Montserrat', sans-serif;
		font-size: 0.8rem;
		color: var(--text-secondary, #6c757d);
	}

	.content {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
		padding-top: 8px;
	}

	/* The panel column only exists when a preview is open. */
	.content.hasPanel {
		grid-template-columns: minmax(0, 1fr) minmax(280px, 420px);
	}

	.gridScroll {
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		scrollbar-gutter: stable;
		/* Room for the sticky selection bar so it never covers the last row. */
		padding-bottom: 64px;
	}

	.emptyState {
		text-align: center;
		padding: 40px 16px;
		color: var(--text-secondary, #6c757d);
		font-family: 'Montserrat', sans-serif;
	}

	@media (max-width: 960px) {
		.reviewContainer {
			flex-direction: column;
		}

		.mainArea {
			padding: 6px 8px;
		}
	}

	@media (max-width: 1023px) {
		/* The panel turns into a fixed floating window in its own CSS. */
		.content.hasPanel {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
