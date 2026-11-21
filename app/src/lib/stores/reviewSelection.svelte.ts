/**
 * Selection + triage flags for the review grid.
 *
 * Svelte 5 runes with `SvelteSet`, so adding/removing an id is reactive without
 * the "reassign a new Set to trigger" dance used by the older pages
 * (`postsSmart`, `postsDynamic`).
 *
 * Selection semantics follow the OS file explorer:
 *   - plain click selects one item and sets the anchor
 *   - ctrl/cmd click toggles one item and moves the anchor
 *   - shift click selects the contiguous range from the anchor (replacing the
 *     selection; ctrl+shift adds to it)
 *   - a marquee drag replaces the selection, ctrl+drag adds to it
 * The anchor is only moved by a plain or ctrl click — never by a range select,
 * so repeatedly shift-clicking keeps extending from the same origin.
 */

import { SvelteSet } from 'svelte/reactivity';

export type ReviewFlag = 'reject' | 'pick';

class ReviewSelection {
	/** Ids that a bulk action would apply to. */
	readonly ids = new SvelteSet<string>();
	/** Ids marked with `X` (reject) — the "mark now, delete later" triage set. */
	readonly rejects = new SvelteSet<string>();
	/** Ids marked with `P` (pick) — explicitly kept. */
	readonly picks = new SvelteSet<string>();

	/** Range origin for shift-click. */
	anchorId = $state<string | null>(null);

	get count(): number {
		return this.ids.size;
	}

	get flaggedCount(): number {
		return this.rejects.size;
	}

	has(id: string): boolean {
		return this.ids.has(id);
	}

	flagOf(id: string): ReviewFlag | null {
		if (this.rejects.has(id)) return 'reject';
		if (this.picks.has(id)) return 'pick';
		return null;
	}

	clear(): void {
		this.ids.clear();
		this.anchorId = null;
	}

	/** Plain click: select exactly this item and make it the anchor. */
	selectOnly(id: string): void {
		this.ids.clear();
		this.ids.add(id);
		this.anchorId = id;
	}

	/** Ctrl/cmd click: toggle one item and move the anchor to it. */
	toggle(id: string): void {
		if (this.ids.has(id)) this.ids.delete(id);
		else this.ids.add(id);
		this.anchorId = id;
	}

	/**
	 * Shift click: select the contiguous run from the anchor to `id`.
	 * `additive` keeps the existing selection (ctrl+shift).
	 */
	selectRange(order: string[], id: string, additive = false): void {
		const anchor = this.anchorId;
		const to = order.indexOf(id);
		if (to === -1) return;

		const from = anchor ? order.indexOf(anchor) : -1;
		if (from === -1) {
			// No usable anchor (filter changed, item removed): behave like a plain click.
			this.selectOnly(id);
			return;
		}

		if (!additive) this.ids.clear();
		const [start, end] = from <= to ? [from, to] : [to, from];
		for (let i = start; i <= end; i++) this.ids.add(order[i]);
		// Anchor is intentionally left alone so repeated shift-clicks extend.
	}

	/** Replace the whole selection (marquee drag, select-all). */
	setAll(ids: Iterable<string>): void {
		this.ids.clear();
		for (const id of ids) this.ids.add(id);
	}

	/** Add to the selection without touching the anchor (ctrl+drag). */
	addAll(ids: Iterable<string>): void {
		for (const id of ids) this.ids.add(id);
	}

	/** Drop ids that no longer exist (after a delete or a filter change). */
	retain(ids: Iterable<string>): void {
		const keep = new Set(ids);
		for (const id of [...this.ids]) if (!keep.has(id)) this.ids.delete(id);
		for (const id of [...this.rejects]) if (!keep.has(id)) this.rejects.delete(id);
		for (const id of [...this.picks]) if (!keep.has(id)) this.picks.delete(id);
		if (this.anchorId && !keep.has(this.anchorId)) this.anchorId = null;
	}

	/** Cycle a triage flag: none → reject → pick → none. */
	cycleFlag(id: string): ReviewFlag | null {
		const current = this.flagOf(id);
		this.rejects.delete(id);
		this.picks.delete(id);
		if (current === null) {
			this.rejects.add(id);
			return 'reject';
		}
		if (current === 'reject') {
			this.picks.add(id);
			return 'pick';
		}
		return null;
	}

	setFlag(id: string, flag: ReviewFlag | null): void {
		this.rejects.delete(id);
		this.picks.delete(id);
		if (flag === 'reject') this.rejects.add(id);
		if (flag === 'pick') this.picks.add(id);
	}

	/**
	 * The `X`-flagged rejects — the target of "Delete N flagged". Only rejects,
	 * not picks: a pick is an explicit "keep", so it must never be deleted by a
	 * bulk gesture that started as a triage pass.
	 */
	flaggedIds(): string[] {
		return [...this.rejects];
	}
}

export const reviewSelection = new ReviewSelection();
