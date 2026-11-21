<script lang="ts">
	import ReviewCell from './reviewCell.svelte';
	import { reviewSelection } from '$lib/stores/reviewSelection.svelte.ts';

	interface GridImage {
		_id: string;
		originalName?: string;
		type?: string;
		imagePath: string;
		thumbnailPath?: string;
		previewPath?: string;
		sizeBytes?: number | null;
	}

	let {
		images,
		onopen,
		ondelete
	}: {
		images: GridImage[];
		onopen?: (id: string) => void;
		ondelete?: () => void;
	} = $props();

	let gridEl: HTMLDivElement | undefined = $state();
	let scrollEl: HTMLElement | null = null;
	let focusIndex = $state(0);

	/** Marquee rectangle in client coordinates (rendered `position: fixed`). */
	let marquee = $state<{ left: number; top: number; width: number; height: number } | null>(null);
	let dragging = $state(false);

	const EDGE = 56; // px from the scroll edge that starts auto-scrolling
	const EDGE_SPEED = 18; // px per frame at the very edge

	let pointer = { x: 0, y: 0 };
	let dragStart = { x: 0, y: 0 };
	let dragBase: string[] = [];
	let dragAdditive = false;
	let dragMoved = false;
	let suppressClick = false;
	let frame = 0;

	const order = $derived(images.map((image) => image._id));

	/** Keep the selection valid when the list changes (delete, filter, append). */
	$effect(() => {
		reviewSelection.retain(order);
		if (focusIndex >= order.length) focusIndex = Math.max(0, order.length - 1);
	});

	function cellEl(id: string): HTMLElement | null {
		return gridEl?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`) ?? null;
	}

	function columns(): number {
		if (!gridEl) return 1;
		const template = getComputedStyle(gridEl).gridTemplateColumns;
		return Math.max(1, template.split(' ').filter(Boolean).length);
	}

	function focusCell(index: number) {
		const clamped = Math.min(Math.max(index, 0), order.length - 1);
		if (clamped < 0) return;
		focusIndex = clamped;
		cellEl(order[clamped])?.focus();
	}

	function scrollIntoView(index: number) {
		const id = order[index];
		if (!id) return;
		cellEl(id)?.scrollIntoView({ block: 'nearest' });
	}

	// --- marquee ------------------------------------------------------------

	function hitsInRect(rect: {
		left: number;
		top: number;
		width: number;
		height: number;
	}): string[] {
		if (!gridEl) return [];
		const right = rect.left + rect.width;
		const bottom = rect.top + rect.height;
		const hits: string[] = [];

		for (const el of gridEl.querySelectorAll<HTMLElement>('[data-id]')) {
			const box = el.getBoundingClientRect();
			// Touch the marquee rather than requiring full containment — matches
			// how Explorer behaves and makes short drags usable.
			if (box.right < rect.left || box.left > right) continue;
			if (box.bottom < rect.top || box.top > bottom) continue;
			const id = el.dataset.id;
			if (id) hits.push(id);
		}
		return hits;
	}

	function updateMarquee() {
		const left = Math.min(dragStart.x, pointer.x);
		const top = Math.min(dragStart.y, pointer.y);
		const width = Math.abs(pointer.x - dragStart.x);
		const height = Math.abs(pointer.y - dragStart.y);

		marquee = { left, top, width, height };
		const hits = hitsInRect(marquee);

		if (dragAdditive) {
			reviewSelection.setAll(dragBase);
			reviewSelection.addAll(hits);
		} else {
			reviewSelection.setAll(hits);
		}
	}

	function autoScroll(): boolean {
		if (!scrollEl) return false;
		const box = scrollEl.getBoundingClientRect();
		let delta = 0;

		if (pointer.y < box.top + EDGE) {
			delta = -EDGE_SPEED * Math.min(1, (box.top + EDGE - pointer.y) / EDGE);
		} else if (pointer.y > box.bottom - EDGE) {
			delta = EDGE_SPEED * Math.min(1, (pointer.y - (box.bottom - EDGE)) / EDGE);
		}

		if (delta === 0) return false;
		const before = scrollEl.scrollTop;
		scrollEl.scrollTop += delta;
		return scrollEl.scrollTop !== before;
	}

	function tick() {
		if (!dragging) return;
		autoScroll();
		updateMarquee();
		frame = requestAnimationFrame(tick);
	}

	function onPointerDown(event: PointerEvent) {
		if (event.button !== 0) return;

		// Clear any stale suppression from a previous drag that ended outside the
		// grid: no click fires there, so endDrag's flag would otherwise swallow
		// the next legitimate click. Must happen before the cell early-return,
		// since a click on a cell is exactly the case that needs clearing.
		suppressClick = false;

		const target = event.target as HTMLElement;
		// Only empty grid space starts a marquee; a cell click selects instead.
		if (target.closest('[data-id]')) return;

		dragging = true;
		dragMoved = false;
		dragStart = { x: event.clientX, y: event.clientY };
		pointer = { ...dragStart };
		dragBase = [...reviewSelection.ids];
		dragAdditive = event.ctrlKey || event.metaKey;
		// The page owns the scroll container; find it without prop plumbing.
		scrollEl = gridEl?.closest('[data-scroll]') as HTMLElement | null;
		marquee = { left: dragStart.x, top: dragStart.y, width: 0, height: 0 };

		if (!dragAdditive) reviewSelection.clear();
		frame = requestAnimationFrame(tick);
	}

	function onPointerMove(event: PointerEvent) {
		if (!dragging) return;
		pointer = { x: event.clientX, y: event.clientY };
		if (Math.abs(pointer.x - dragStart.x) > 3 || Math.abs(pointer.y - dragStart.y) > 3) {
			dragMoved = true;
		}
	}

	function endDrag() {
		if (!dragging) return;
		dragging = false;
		cancelAnimationFrame(frame);
		marquee = null;
		// A drag that actually moved should not also fire a click that clears.
		suppressClick = dragMoved;
		dragMoved = false;
	}

	// --- click / keyboard ---------------------------------------------------

	function onClick(event: MouseEvent) {
		if (suppressClick) {
			suppressClick = false;
			return;
		}

		const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-id]');
		const id = cell?.dataset.id;

		if (!id) {
			reviewSelection.clear();
			return;
		}

		const index = order.indexOf(id);
		if (index !== -1) focusIndex = index;

		if (event.shiftKey) {
			reviewSelection.selectRange(order, id, event.ctrlKey || event.metaKey);
		} else if (event.ctrlKey || event.metaKey) {
			reviewSelection.toggle(id);
		} else {
			reviewSelection.selectOnly(id);
			onopen?.(id);
		}
	}

	function onKeyDown(event: KeyboardEvent) {
		const key = event.key;
		const cols = columns();
		const shift = event.shiftKey;
		const mod = event.ctrlKey || event.metaKey;

		if (key === 'ArrowRight' || key === 'ArrowLeft' || key === 'ArrowDown' || key === 'ArrowUp') {
			event.preventDefault();
			const step =
				key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : key === 'ArrowDown' ? cols : -cols;
			const next = Math.min(Math.max(focusIndex + step, 0), order.length - 1);
			focusCell(next);
			scrollIntoView(next);
			if (shift) reviewSelection.selectRange(order, order[next], mod);
			return;
		}

		if (key === ' ' || key === 'Spacebar') {
			event.preventDefault();
			const id = order[focusIndex];
			if (id) reviewSelection.toggle(id);
			return;
		}

		if (key === 'a' && mod) {
			event.preventDefault();
			reviewSelection.setAll(order);
			return;
		}

		if (key === 'Escape') {
			reviewSelection.clear();
			return;
		}

		if (key === 'x' || key === 'X') {
			event.preventDefault();
			const id = order[focusIndex];
			if (id) {
				reviewSelection.setFlag(id, 'reject');
				focusCell(focusIndex + 1);
				scrollIntoView(focusIndex);
			}
			return;
		}

		if (key === 'p' || key === 'P') {
			event.preventDefault();
			const id = order[focusIndex];
			if (id) {
				reviewSelection.setFlag(id, 'pick');
				focusCell(focusIndex + 1);
				scrollIntoView(focusIndex);
			}
			return;
		}

		if (key === 'Delete' || key === 'Backspace') {
			event.preventDefault();
			ondelete?.();
		}
	}
</script>

<svelte:window onpointermove={onPointerMove} onpointerup={endDrag} />

<div
	class="grid"
	class:dragging
	bind:this={gridEl}
	role="grid"
	aria-multiselectable="true"
	aria-label="Review images"
	tabindex="-1"
	onpointerdown={onPointerDown}
	onclick={onClick}
	onkeydown={onKeyDown}
>
	{#each images as image, index (image._id)}
		<ReviewCell
			{image}
			selected={reviewSelection.has(image._id)}
			flag={reviewSelection.flagOf(image._id)}
			focused={index === focusIndex}
		/>
	{/each}
</div>

{#if marquee}
	<div
		class="marquee"
		style:left="{marquee.left}px"
		style:top="{marquee.top}px"
		style:width="{marquee.width}px"
		style:height="{marquee.height}px"
	></div>
{/if}

<style>
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
		gap: 8px;
		align-content: start;
		padding: 4px;
		/* Let vertical touch scrolling through; horizontal drags become marquee. */
		touch-action: pan-y;
	}

	.grid.dragging {
		user-select: none;
		-webkit-user-select: none;
		cursor: crosshair;
	}

	.marquee {
		position: fixed;
		z-index: 40;
		pointer-events: none;
		border: 1px dashed var(--text-accent, #4c9aff);
		background: color-mix(in srgb, var(--text-accent, #4c9aff) 22%, transparent);
		box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.25);
		border-radius: 2px;
	}

	@media (max-width: 768px) {
		.grid {
			grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
			gap: 6px;
		}
	}
</style>
