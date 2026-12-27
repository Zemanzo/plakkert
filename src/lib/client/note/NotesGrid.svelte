<script lang="ts">
	import { tick } from 'svelte';
	import { flip } from 'svelte/animate';
	import { isHidden } from '../tags/Tags';
	import { DragReorder } from './DragReorder.svelte';
	import { findAt, placeInGrid, readGridSize } from './GridLayout';
	import Note from './Note.svelte';
	import { isLongNote } from './NoteLength';
	import type { NoteEntry } from './NoteStore.svelte';

	let {
		entries,
		focusedNoteId = $bindable(),
		twoColumns = false,
		tallLongNotes = false,
		selectedIds,
		selecting = false,
		onSelect,
		onMove,
		onCloneNote
	}: {
		entries: NoteEntry[];
		focusedNoteId: string | null;
		/** Shows at least two notes side by side, even when they have to be narrower for that. */
		twoColumns?: boolean;
		/** Shows notes with a lot of content twice as tall. */
		tallLongNotes?: boolean;
		/** The notes that are selected. */
		selectedIds?: ReadonlySet<string>;
		/** While notes are being selected, clicking a note selects it, rather than opening it. */
		selecting?: boolean;
		onSelect?: (id: string, range: boolean) => void;
		/**
		 * Moves a note to another place in `entries`. Only when given can notes be
		 * reordered, by dragging them or with Shift and the arrow keys.
		 */
		onMove?: (from: number, to: number) => Promise<unknown>;
		onCloneNote: (id: string) => void;
	} = $props();

	let grid = $state<HTMLDivElement>();
	let announcement = $state('');

	const ids = $derived(entries.map((entry) => entry.note.id));
	const canReorder = $derived(!!onMove && focusedNoteId === null && entries.length > 1);

	const reorder = new DragReorder({
		ids: () => ids,
		enabled: () => canReorder,
		onMove: (from, to) => move(from, to)
	});

	// While dragging, and until a move has been saved, the notes are shown in the new order.
	const shown = $derived.by(() => {
		const order = reorder.order;
		if (!order) return entries;
		const byId = new Map(entries.map((entry) => [entry.note.id, entry]));
		const ordered = order.flatMap((id) => byId.get(id) ?? []);
		// Notes that showed up meanwhile, e.g. from another device, go first like new notes do.
		return [...entries.filter((entry) => !order.includes(entry.note.id)), ...ordered];
	});

	$effect(() => reorder.settle(ids));

	const reducedMotion =
		typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
	// The dragged note follows the pointer instead. An open note is fixed in place, which a slot
	// that moves would carry along.
	const flipDuration = (id: string) =>
		reducedMotion || focusedNoteId !== null || id === reorder.draggedId ? 0 : 200;

	/**
	 * Long notes are two rows tall, if they should be. Not hidden ones, as that would tell
	 * something about them.
	 */
	const rowsFor = (entry: NoteEntry) =>
		tallLongNotes && !isHidden(entry.tags) && isLongNote(entry.note.data.content) ? 2 : 1;

	/** Where the arrow keys move a note: next to it in the order, or to what's above or below it. */
	function arrowTarget(key: string, from: number) {
		if (key === 'ArrowLeft') return from - 1;
		if (key === 'ArrowRight') return from + 1;
		if ((key !== 'ArrowUp' && key !== 'ArrowDown') || !grid) return null;
		// In the order of `ids`, which isn't the one that's shown while a move is being saved.
		const places = placeInGrid(entries.map(rowsFor), readGridSize(grid).columns);
		const { row, column, rows: height } = places[from];
		if (key === 'ArrowUp') return findAt(places, row - 1, column);
		const below = findAt(places, row + height, column);
		return below === -1 ? ids.length - 1 : below;
	}

	function move(from: number, to: number) {
		announcement = `Moved to position ${to + 1} of ${entries.length}.`;
		return onMove!(from, to);
	}

	async function onkeydown(event: KeyboardEvent) {
		const note = event.target;
		if (!event.shiftKey || !canReorder || !grid) return;
		if (!(note instanceof HTMLElement) || !note.matches('[data-note-id]')) return;

		const id = note.dataset.noteId!;
		const from = ids.indexOf(id);
		const target = arrowTarget(event.key, from);
		if (target === null) return;
		event.preventDefault();

		const to = Math.max(0, Math.min(ids.length - 1, target));
		if (to === from) return;
		reorder.showMoved(from, to);
		move(from, to);
		// Moving the note in the page takes the focus away from it.
		await tick();
		grid.querySelector<HTMLElement>(`[data-note-id="${id}"]`)?.focus();
	}
</script>

<!-- The key presses come from the notes in the grid, which are buttons. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	bind:this={grid}
	class="notesGrid"
	class:twoColumns
	class:dragging={reorder.draggedId !== null}
	{@attach reorder.attach}
	{onkeydown}
>
	{#each shown as entry (entry.note.id)}
		{@const isDragged = entry.note.id === reorder.draggedId}
		<div
			class="slot"
			class:closed={entry.note.id !== focusedNoteId}
			class:isDragged
			data-slot-id={entry.note.id}
			data-rows={rowsFor(entry)}
			style:translate={isDragged ? `${reorder.offset.x}px ${reorder.offset.y}px` : null}
			animate:flip={{ duration: flipDuration(entry.note.id) }}
		>
			<Note
				{entry}
				bind:focusedNoteId
				selected={selectedIds?.has(entry.note.id) ?? false}
				{selecting}
				onSelect={onSelect && ((range) => onSelect(entry.note.id, range))}
				onClone={() => {
					onCloneNote(entry.note.id);
				}}
			/>
		</div>
	{/each}
</div>
<p class="sr-only" aria-live="polite">{announcement}</p>

<style>
	.notesGrid {
		/* The slots' offset parent, which dragging relies on. */
		position: relative;
		--row-height: 250px;
		--gap: 8px;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(350px, 100%), 1fr));
		/* All the same, so notes of two rows leave no gaps between notes (see GridLayout.ts). */
		grid-auto-rows: var(--row-height);
		align-items: start;
		gap: var(--gap);
		align-content: start;
		justify-content: center;
		max-width: 100%;

		&.twoColumns {
			/* Half of the width, minus the gap, so that there are never fewer than two columns. */
			grid-template-columns: repeat(auto-fill, minmax(min(350px, calc(50% - 4px)), 1fr));
		}

		&.dragging,
		&.dragging :global(*) {
			cursor: grabbing;
		}
	}

	/* Smaller notes, when that's what it takes to fit two of them side by side. */
	@media (max-width: 600px) {
		.twoColumns {
			--row-height: 200px;
		}

		.twoColumns .slot.closed :global([data-note-id]) {
			padding-inline: var(--spacing-md);
		}
	}

	.slot {
		--note-height: var(--row-height);

		&[data-rows='2'] {
			--note-height: calc(2 * var(--row-height) + var(--gap));
			grid-row: span 2;
		}

		/* A dropped note glides into its place. */
		transition:
			translate var(--transition-duration) ease,
			rotate var(--transition-duration) ease;

		&.closed {
			/* Holding a note on a touch screen picks it up, rather than selecting text. */
			user-select: none;
			-webkit-touch-callout: none;
		}

		&.isDragged {
			z-index: 1;
			rotate: 2deg;
			filter: drop-shadow(0 8px 12px #0004);
			transition: rotate var(--transition-duration) ease;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.slot {
			transition: none;
		}
	}
</style>
