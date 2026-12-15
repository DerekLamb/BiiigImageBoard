<script lang="ts">
	import { improvSearch } from '$lib/stores/searchStore';

	let { tag = '', edit = false, onDelete } = $props();

	function rawSearchQuery(term: string, negate = false): string {
		const phrase = /\s/.test(term) ? `"${term}"` : term;
		return negate ? `-${phrase}` : phrase;
	}

	function searchQuery(term: string, negate = false): string {
		return encodeURIComponent(rawSearchQuery(term, negate));
	}

	function handleSearchClick(event: MouseEvent, term: string, negate = false) {
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
			return;
		}
		improvSearch.set(rawSearchQuery(term, negate));
	}
</script>

<li class="tag">
	{#if !edit}
		<span class="span-minus"
			><a
				href="/posts?search={searchQuery(tag, true)}"
				onclick={(event) => handleSearchClick(event, tag, true)}>-</a
			></span
		>
	{/if}
	<span class="tag-title"
		><a href="/posts?search={searchQuery(tag)}" onclick={(event) => handleSearchClick(event, tag)}
			>{tag}</a
		></span
	>
	{#if edit}
		<div class="delete-flex">
			<button class="tag-close-icon" onclick={() => onDelete?.(tag)}>x</button>
		</div>
	{/if}
</li>

<style>
	.tag {
		display: flex;
		align-items: center;
		justify-content: flex-start;
		color: #fff;
		font-size: 20px;
		list-style: none;
		border-radius: 6px;
		margin: 5px 10px;
		background-color: #ffab73;
	}
	.tag:hover {
		color: #725e5e;
		background-color: #fab689;
		transition: 0.2s;
	}

	.tag span {
		padding-left: 10px;
	}
	li {
		font-family: 'Montserrat', sans-serif;
		text-decoration: none;
	}

	a {
		width: 100%;
		color: #2d2d2d;
		text-decoration: none;
		padding-right: 10px;
	}

	a:hover {
		color: #5e725e;
		transition: 0.2s;
	}

	.tag-close-icon {
		display: inline;
		background-color: #00000000;
		color: #c90000;
		border: none;
		cursor: pointer;
		margin: 0 3px;
		font-size: 1rem;
	}

	.delete-flex {
		display: flex;
		flex: 1;
		justify-content: flex-end;
		align-items: center;
	}
</style>
