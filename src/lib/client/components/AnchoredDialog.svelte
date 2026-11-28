<script lang="ts">
	import type { Snippet } from 'svelte';

	// A dialog that opens next to what it belongs to, e.g. a button in the settings, on top of the
	// rest, rather than growing the page where it was opened. Give that element `anchor-name: <anchor>`
	// in CSS. The browser places it, below or above, wherever there's more room; without anchor
	// positioning, it's in the middle of the screen. It's modal: the rest waits until it's closed.

	let {
		anchor,
		open = $bindable(false),
		title,
		dismissible = true,
		onclose,
		children
	}: {
		/** The anchor name of what it opens next to, e.g. `--change-password`. */
		anchor: string;
		open?: boolean;
		title: string;
		/**
		 * Whether Escape, or clicking next to it, closes it. Turn it off while something's busy, or
		 * while it shows something that's shown only once, such as a recovery key.
		 */
		dismissible?: boolean;
		/** When it closes, however that is: for an `open` that isn't bound. */
		onclose?: () => void;
		children: Snippet;
	} = $props();

	const id = $props.id();
	let dialog = $state<HTMLDialogElement>();
	/** Set when what it belongs to is out of sight, e.g. scrolled away: it's in the middle then. */
	let centered = $state(false);

	$effect(() => {
		if (!dialog) return;
		if (open && !dialog.open) {
			centered = false;
			dialog.showModal();
			const { top, bottom, left, right } = dialog.getBoundingClientRect();
			centered = top < 0 || left < 0 || bottom > innerHeight || right > innerWidth;
		} else if (!open && dialog.open) {
			dialog.close();
		}
	});
</script>

<!-- A click on the dialog itself, rather than its content, is a click on the backdrop. -->
<dialog
	bind:this={dialog}
	class:centered
	style:position-anchor={anchor}
	aria-labelledby="{id}-title"
	onclose={() => {
		open = false;
		onclose?.();
	}}
	oncancel={(event) => {
		if (!dismissible) event.preventDefault();
	}}
	onclick={(event) => {
		if (dismissible && event.target === dialog) open = false;
	}}
>
	{#if open}
		<div class="content">
			<h3 id="{id}-title">{title}</h3>
			{@render children()}
		</div>
	{/if}
</dialog>

<style>
	dialog {
		/* Tailwind's reset removes the margin that centers dialogs, which is where it goes without
		   anchor positioning. */
		margin: auto;
		width: min(28rem, calc(100vw - 2 * var(--spacing-lg)));
		max-height: calc(100dvh - 2 * var(--spacing-lg));
		overflow: auto;
		padding: 0;
		border: none;
		border-radius: var(--radius-lg);
		background: var(--color-background-header);
		color: var(--color-text-primary);
		box-shadow: 0 8px 32px #0006;

		&::backdrop {
			background: #0006;
		}

		/* Below what it belongs to, lined up with its right edge, or above it if there's more room
		   there; as tall as there's room for, and scrolling beyond that. */
		@supports (position-area: bottom) {
			&:not(.centered) {
				inset: auto;
				margin: var(--spacing-sm) 0;
				position-area: bottom span-left;
				position-try-fallbacks: flip-block;
				position-try-order: most-height;
				max-height: calc(100% - var(--spacing-sm));
			}
		}
	}

	.content {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		padding: var(--spacing-lg);
		font-size: 0.9rem;

		h3 {
			font-size: 1rem;
			font-weight: 500;
		}

		/* What dialogs hold, mostly forms, looks the same in each. */
		:global(p) {
			font-size: 0.85rem;
			line-height: 1.3;
		}

		:global(form) {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-md);
		}

		:global(.field) {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-xs);
			font-size: 0.85rem;
		}

		:global(.actions) {
			display: flex;
			flex-wrap: wrap;
			justify-content: flex-end;
			gap: var(--spacing-sm);
			margin-top: var(--spacing-xs);
		}

		:global(.error) {
			color: var(--color-red);
		}
	}
</style>
