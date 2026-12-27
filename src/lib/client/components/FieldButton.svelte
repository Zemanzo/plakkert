<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements';

	// An icon at the end of a text field that does something with what's in it, e.g. show or copy
	// it. It's on top of the field: put both in something with `position: relative`, and leave room
	// for it with `padding-right: 2.25em`. It needs an `aria-label`.

	let { children, ...rest }: HTMLButtonAttributes = $props();
</script>

<button type="button" {...rest}>
	{@render children?.()}
</button>

<style>
	button {
		position: absolute;
		top: 50%;
		right: 0.4em;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 1.6em;
		height: 1.6em;
		translate: 0 -50%;
		color: var(--color-text-primary);
		opacity: 0.5;
		cursor: pointer;
		border-radius: var(--radius-sm);

		&:hover,
		&:focus-visible,
		&[aria-pressed='true'] {
			opacity: 1;
		}

		:global(svg) {
			width: 1.25em;
			height: 1.25em;
		}
	}
</style>
