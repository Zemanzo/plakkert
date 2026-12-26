<script lang="ts">
	import { fade } from 'svelte/transition';
	import { getContext, onDestroy, tick, untrack } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import SearchIcon from '@iconify-svelte/lucide/search';
	import SelectIcon from '@iconify-svelte/lucide/square-dashed-mouse-pointer';
	import TrashIcon from '@iconify-svelte/lucide/trash-2';
	import CloseIcon from '@iconify-svelte/lucide/x';
	import { isRemovingNoteEntry, updateNoteEntry } from '../AppHistory';
	import Button from '../components/Button.svelte';
	import { parseSearchQuery } from '../search/Search';
	import { preferencesOf } from '../settings/Preferences';
	import SyncStatus from '../sync/SyncStatus.svelte';
	import { isTrashed, TRASH_RETENTION_DAYS } from '../tags/Tags';
	import type { RuntimeUser } from '#lib/types.js';
	import { toasts } from '../components/ToastStore.svelte';
	import { confirmEmptyTrash, moveNote } from './NoteActions';
	import { createNote } from './NotesCRUD';
	import NotesGrid from './NotesGrid.svelte';
	import SelectionBar from './SelectionBar.svelte';
	import type { NoteEntry, NoteStore } from './NoteStore.svelte';
	import { belongsToView, selectNotes, type NotesViewKind } from './Views';

	let { view }: { view: NotesViewKind } = $props();

	const user = getContext<() => RuntimeUser>('user')();
	const store = getContext<() => NoteStore>('notes')();

	let focusedNoteId = $state<string | null>(null);
	let hasFocusedNote = $derived(focusedNoteId !== null);
	let searchInput = $state<HTMLInputElement>();

	const viewKey = $derived(view.kind === 'tag' ? `tag:${view.tag}` : view.kind);
	const terms = $derived(parseSearchQuery(store.searchQuery));
	// The open note stays, even if an edit makes it stop matching the search.
	const selection = $derived(
		store.entries && selectNotes(store.entries, view, terms, focusedNoteId)
	);
	const isEmpty = $derived(selection?.main.length === 0 && selection.archived.length === 0);

	// Notes are shown a page at a time, and more are added when scrolling down, since showing
	// hundreds of notes at once makes the app slow. Searching still goes through all notes.
	const PAGE_SIZE = 50;
	let limit = $derived.by(() => {
		// Starts over in another view or search.
		void viewKey;
		void store.searchQuery;
		return PAGE_SIZE;
	});
	/** The first `count` notes, and as many more as it takes to include the open note. */
	function firstNotes(entries: NoteEntry[], count: number) {
		const open =
			focusedNoteId === null ? -1 : entries.findIndex((e) => e.note.id === focusedNoteId);
		return entries.slice(0, Math.max(0, count, open + 1));
	}
	const shownMain = $derived(selection ? firstNotes(selection.main, limit) : []);
	const shownArchived = $derived(
		selection ? firstNotes(selection.archived, limit - shownMain.length) : []
	);
	const hasMore = $derived(
		!!selection &&
			shownMain.length + shownArchived.length < selection.main.length + selection.archived.length
	);

	/** Shows the next page once the end of the notes comes near. */
	function loadMore(element: HTMLElement) {
		// Observing anew after every page, in case the end of the notes is still in sight.
		void limit;
		const observer = new IntersectionObserver(
			(observed) => {
				if (observed.some((entry) => entry.isIntersecting)) limit += PAGE_SIZE;
			},
			{ root: element.closest('.scroll-container'), rootMargin: '0px 0px 100% 0px' }
		);
		observer.observe(element);
		return () => observer.disconnect();
	}
	// Selecting notes, to do something with all of them at once: by Ctrl-clicking them (or
	// Ctrl+Space), Shift-clicking for all notes from the one selected last, Ctrl+A for all of them,
	// or by turning on selecting with the button for it.

	/** Whether selecting was turned on with its button, which also works without a keyboard. */
	let selectMode = $state(false);
	let selectedIds = $state.raw<ReadonlySet<string>>(new Set());
	let toolbar = $state<HTMLElement>();
	/**
	 * The selected notes that are still in this view, which they leave when they're e.g. archived.
	 * Searching doesn't change which notes are selected.
	 */
	const selectedEntries = $derived(
		selectedIds.size === 0
			? []
			: (store.entries ?? []).filter(
					(entry) => selectedIds.has(entry.note.id) && belongsToView(entry, view)
				)
	);
	const selecting = $derived(selectMode || selectedEntries.length > 0);
	/** All notes in the view, also those that aren't shown yet, but only those matching the search. */
	const allInView = $derived(selection ? [...selection.main, ...selection.archived] : []);
	const canSelectAll = $derived(allInView.some((entry) => !selectedIds.has(entry.note.id)));

	function select(ids: Iterable<string>, add: (id: string) => boolean) {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- replaced as a whole, never mutated after
		const next = new Set(selectedEntries.map((entry) => entry.note.id));
		for (const id of ids) {
			if (add(id)) next.add(id);
			else next.delete(id);
		}
		selectedIds = next;
	}

	/** The note selected or deselected last, from where Shift selects a range of notes. */
	let anchorId: string | null = null;

	function selectNote(id: string, range: boolean) {
		const ids = allInView.map((entry) => entry.note.id);
		const from = anchorId === null || !selecting ? -1 : ids.indexOf(anchorId);
		const to = ids.indexOf(id);
		if (range && from !== -1 && to !== -1) {
			// In the order they're shown in. Notes in between are always shown too.
			select(ids.slice(Math.min(from, to), Math.max(from, to) + 1), () => true);
		} else {
			anchorId = id;
			select([id], () => !selectedIds.has(id));
		}
	}

	const selectAll = () => {
		select(
			allInView.map((entry) => entry.note.id),
			() => canSelectAll
		);
	};

	$effect(() => {
		store.selecting = selecting;
		return () => (store.selecting = false);
	});

	async function startSelecting() {
		selectMode = true;
		// The button is replaced by the selection's toolbar, so the focus moves there.
		await tick();
		toolbar?.querySelector<HTMLElement>('.selectionBar button')?.focus();
	}

	async function stopSelecting() {
		const hadFocus = toolbar?.contains(document.activeElement) ?? false;
		selectMode = false;
		selectedIds = new Set();
		if (!hadFocus) return;
		await tick();
		toolbar?.querySelector<HTMLElement>('.selectButton')?.focus();
	}

	// New notes are neither archived nor trashed, so they'd be hidden right away in those views.
	const canCreate = $derived(view.kind === 'notes' || view.kind === 'tag');
	// The archive and the trash are in the order notes ended up there.
	const canReorder = $derived(view.kind === 'notes' || view.kind === 'tag');
	const { twoColumnsOnNarrowScreens: twoColumns, tallLongNotes } = preferencesOf(user);

	async function move(entries: NoteEntry[], from: number, to: number) {
		try {
			await moveNote(entries, from, to, user.id);
		} catch (error) {
			console.error('Failed to move the note', error);
			toasts.show('The note couldn’t be moved.');
		}
	}
	// "Empty trash" empties all of it, not just the notes that match the search.
	const trashedEntries = $derived(
		view.kind === 'trash' ? (store.entries ?? []).filter((entry) => isTrashed(entry.tags)) : []
	);

	const searchPlaceholder = $derived.by(() => {
		switch (view.kind) {
			case 'tag':
				return `Search “${view.tag}”`;
			case 'archive':
				return 'Search the archive';
			case 'trash':
				return 'Search the trash';
			default:
				return 'Search notes';
		}
	});

	$effect(() => {
		// Close the open note, and stop selecting, when switching to another view.
		void viewKey;
		focusedNoteId = null;
		untrack(() => {
			selectMode = false;
			selectedIds = new Set();
		});
	});

	// An open note has its own history entry, so the back button or gesture closes it, rather than
	// leaving the page. Closing it any other way removes the entry again.
	let destroyed = false;
	onDestroy(() => (destroyed = true));
	$effect(() => {
		void focusedNoteId;
		untrack(() => void updateNoteEntry(() => (destroyed ? null : focusedNoteId)));
	});
	// Derived, so other changes to the page's state don't close a note that was just opened.
	const openNoteId = $derived(page.state.openNoteId);
	$effect(() => {
		// Going back. Going forward again doesn't reopen the note, which may have left the view.
		void openNoteId;
		untrack(() => {
			// Another note may have been opened while the entry of the one before it was removed.
			if (!openNoteId && !isRemovingNoteEntry()) focusedNoteId = null;
		});
	});

	// Whether the open note has been shown. A new note is opened before it shows up in the list.
	let focusedNoteShown = false;
	$effect(() => {
		if (focusedNoteId === null || !selection) {
			focusedNoteShown = false;
			return;
		}
		const shown = [...selection.main, ...selection.archived].some(
			(entry) => entry.note.id === focusedNoteId
		);
		if (shown) {
			focusedNoteShown = true;
		} else if (focusedNoteShown) {
			// It left this view while open, e.g. it was archived or deleted on another device.
			focusedNoteId = null;
		}
	});

	async function addNote() {
		// A new, empty note wouldn't match the search, and so wouldn't show up.
		store.searchQuery = '';
		// The note shows up through the store, and focuses itself once it does. In a tag's view, it
		// gets that tag.
		focusedNoteId = await createNote(
			user,
			view.kind === 'tag' ? { [view.tag]: Date.now() } : undefined
		);
	}

	async function onCloneNote(id: string) {
		const originalData = store.entries?.find((entry) => entry.note.id === id)?.note.data;
		if (!originalData) {
			return;
		}
		const newId = await createNote(
			user,
			view.kind === 'tag' ? { [view.tag]: Date.now() } : undefined,
			originalData.content,
			originalData.meta
		);
		toasts.show('A copy of the note has been created.', {
			label: 'Open',
			run: () => {
				focusedNoteId = newId;
			}
		});
	}

	const isTyping = (target: EventTarget | null) =>
		target instanceof HTMLElement &&
		(target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

	function onkeydown(event: KeyboardEvent) {
		// Escape closes an open popover or dialog first, e.g. canceling "Delete forever?" shouldn't
		// close the note as well. Nothing behind a dialog can be focused either.
		if (document.querySelector(':popover-open, dialog[open]')) return;

		if (event.key === 'Escape') {
			if (focusedNoteId !== null) {
				focusedNoteId = null;
			} else if (event.target === searchInput) {
				store.searchQuery = '';
				searchInput?.blur();
			} else if (selecting) {
				void stopSelecting();
			}
		} else if (
			(event.ctrlKey || event.metaKey) &&
			event.key.toLowerCase() === 'a' &&
			focusedNoteId === null &&
			!isTyping(event.target)
		) {
			// Selects all notes in the view (that match the search), rather than the page's text.
			event.preventDefault();
			selectAll();
		} else if (event.key === '/' && focusedNoteId === null && !isTyping(event.target)) {
			// Like many sites, "/" jumps to the search field.
			event.preventDefault();
			searchInput?.focus();
		}
	}
</script>

<svelte:window {onkeydown} />

<div class="notesView" data-view={view.kind}>
	<div class="toolbar" class:selecting bind:this={toolbar}>
		<SyncStatus />
		<div class="actions">
			{#if selecting}
				<!-- In place of the search field and the new note button. -->
				<SelectionBar
					entries={selectedEntries}
					{view}
					{canSelectAll}
					onSelectAll={selectAll}
					onClose={stopSelecting}
					onDone={stopSelecting}
				/>
			{:else}
				<button
					class="selectButton"
					aria-label="Select notes"
					title="Select notes (or Ctrl+click them)"
					disabled={allInView.length === 0}
					onclick={startSelecting}
				>
					<SelectIcon width="22px" />
				</button>
				<div class="search">
					<SearchIcon width="18px" aria-hidden="true" />
					<input
						bind:this={searchInput}
						bind:value={store.searchQuery}
						type="search"
						placeholder={searchPlaceholder}
						aria-label={searchPlaceholder}
						aria-keyshortcuts="/"
					/>
					{#if store.searchQuery}
						<button
							class="clear"
							aria-label="Clear search"
							onclick={() => {
								store.searchQuery = '';
								searchInput?.focus();
							}}
						>
							<CloseIcon width="18px" />
						</button>
					{/if}
				</div>
				{#if canCreate}
					<!-- Just "+ New" on the narrowest screens, but always named in full. -->
					<Button onclick={addNote} aria-label="New note">
						+ New<span class="long"> note</span>
					</Button>
				{/if}
			{/if}
		</div>
		{#if view.kind === 'trash' && !selecting}
			<!-- At the far end, away from the search field, so it isn't clicked by accident. -->
			<Button
				--bg="var(--color-red)"
				disabled={trashedEntries.length === 0}
				onclick={() => confirmEmptyTrash(trashedEntries, user.id)}
			>
				<TrashIcon width="20px" aria-hidden="true" />Empty trash
			</Button>
		{/if}
	</div>

	{#if hasFocusedNote}
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="modal-background"
			transition:fade={{ duration: 200 }}
			onclick={() => (focusedNoteId = null)}
		></div>
	{/if}

	<div class="scroll-container">
		{#if view.kind === 'archive'}
			<p class="explainer">
				Archived notes stay out of the way of your other notes, but still show up when you search
				them.
			</p>
		{:else if view.kind === 'trash'}
			<p class="explainer">
				Notes in the trash are deleted forever after {TRASH_RETENTION_DAYS} days. Notes you shared stay
				available to others until then.
			</p>
		{/if}

		{#if store.loadError}
			<p class="message">Error loading notes: {store.loadError.message}</p>
		{:else if !selection}
			<p class="message">Loading...</p>
		{:else}
			{#if isEmpty}
				<p class="message">
					{#if terms.length > 0}
						No notes match “{store.searchQuery.trim()}”.
					{:else if view.kind === 'tag'}
						No notes with this tag.
					{:else if view.kind === 'archive'}
						No archived notes.
					{:else if view.kind === 'trash'}
						The trash is empty.
					{:else}
						No notes yet. Click “New note” to create your first note!
					{/if}
				</p>
			{/if}

			<!-- The shown notes are the first ones of `selection.main`, so their positions are the
			     same in both. -->
			<NotesGrid
				entries={shownMain}
				bind:focusedNoteId
				{twoColumns}
				{tallLongNotes}
				{selectedIds}
				{selecting}
				onSelect={selectNote}
				onMove={canReorder && !selecting ? (from, to) => move(selection.main, from, to) : undefined}
				{onCloneNote}
			/>

			{#if shownArchived.length > 0}
				<h3 class="sectionHeading">Archived</h3>
				<NotesGrid
					entries={shownArchived}
					bind:focusedNoteId
					{twoColumns}
					{tallLongNotes}
					{selectedIds}
					{selecting}
					onSelect={selectNote}
					{onCloneNote}
				/>
			{/if}

			{#if hasMore}
				<div class="loadMore" {@attach loadMore}></div>
			{/if}

			{#if selection.trashedMatches > 0}
				<p class="hint">
					{selection.trashedMatches === 1
						? '1 matching note'
						: `${selection.trashedMatches} matching notes`} in the
					<a href={resolve('/(notes)/trash')}>trash</a>.
				</p>
			{/if}

			{#if store.failedCount > 0}
				<p class="hint">
					{store.failedCount === 1 ? '1 note' : `${store.failedCount} notes`} could not be decrypted.
				</p>
			{/if}
		{/if}
	</div>
</div>

<style>
	.notesView {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;

		/* Comic book style patterns, to tell the archive and the trash apart from the other notes at a
		   glance: halftone dots for the archive, hatching for the trash. */
		&[data-view='archive'] {
			background-image:
				radial-gradient(var(--color-pattern) 2px, transparent 2.5px),
				radial-gradient(var(--color-pattern) 2px, transparent 2.5px);
			background-size: 16px 16px;
			background-position:
				0 0,
				8px 8px;
		}

		&[data-view='trash'] {
			background-image: repeating-linear-gradient(
				-45deg,
				var(--color-pattern) 0 2px,
				transparent 2px 10px
			);
		}
	}

	.toolbar {
		display: flex;
		padding: var(--spacing-lg);
		gap: var(--spacing-md);
		align-items: center;
		height: calc(var(--spacing-xxl) * 2);
	}

	.actions {
		display: flex;
		flex: 1;
		min-width: 0;
		gap: var(--spacing-md);
		justify-content: center;
		align-items: center;
	}

	.search {
		display: flex;
		align-items: center;
		gap: var(--spacing-sm);
		flex: 0 1 28rem;
		min-width: 0;
		padding-inline: var(--spacing-md) var(--spacing-sm);
		border-radius: var(--radius-lg);
		background: var(--color-input-background);
		color: var(--color-text-primary);

		&:focus-within {
			outline: 2px solid var(--color-yellow);
		}

		:global(svg) {
			flex-shrink: 0;
			opacity: 0.6;
		}

		input {
			flex: 1;
			min-width: 0;
			padding-inline: 0;
			background: transparent;
			outline: none;

			&::-webkit-search-cancel-button {
				display: none;
			}
		}

		.clear {
			display: flex;
			padding: var(--spacing-sm);
			border-radius: 50%;
			cursor: pointer;

			&:hover {
				background: #8883;
			}
		}
	}

	.selectButton {
		display: flex;
		flex-shrink: 0;
		padding: var(--spacing-sm);
		border-radius: 50%;
		color: var(--color-text-primary);
		cursor: pointer;

		&:hover:not(:disabled) {
			background: #8883;
		}

		&:disabled {
			opacity: 0.4;
			cursor: default;
		}
	}

	.scroll-container {
		/* Also contains what is positioned absolutely, e.g. text for screen readers, which would
		   otherwise make the whole page scroll. */
		position: relative;
		overflow: auto;
		flex: 1;
		padding: 0 var(--spacing-lg) var(--spacing-lg);
	}

	.explainer {
		margin: 0 0 var(--spacing-lg);
		font-size: 0.8rem;
		opacity: 0.6;
	}

	.message {
		font-family: var(--font-family-display);
		font-size: 1.3rem;
		text-align: center;
	}

	.loadMore {
		height: 1px;
	}

	.sectionHeading {
		margin: var(--spacing-xl) 0 var(--spacing-md);
		font-family: var(--font-family-display);
		font-size: 1.2rem;
		font-weight: normal;
		opacity: 0.8;
	}

	.hint {
		margin: var(--spacing-xl) 0 0;
		text-align: center;
		opacity: 0.8;

		a {
			color: inherit;
		}
	}

	.modal-background {
		background: rgba(0, 0, 0, 0.5);
		position: fixed;
		top: 0;
		left: 0;
		width: 100vw;
		height: 100vh;
	}

	/* On narrow screens, where the navigation is a row above this one, the selection takes its
	   place too: one row for what is selected, and one for what to do with it. */
	@media (max-width: 700px) {
		.toolbar.selecting {
			/* Its own height, plus that of the navigation's row (40px, see NotesNav). */
			height: calc(var(--spacing-xxl) * 2 + 40px);
			padding-top: 0;
			align-items: stretch;

			> :global(.syncStatus) {
				display: none;
			}
		}
	}

	@media (max-width: 419px) {
		.long {
			display: none;
		}
	}

	@media (max-width: 600px) {
		.toolbar,
		.actions {
			gap: var(--spacing-sm);
		}

		.toolbar {
			padding: var(--spacing-md);
		}

		.scroll-container {
			padding: 0 var(--spacing-md) var(--spacing-md);
		}
	}
</style>
