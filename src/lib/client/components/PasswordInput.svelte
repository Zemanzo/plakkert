<script lang="ts">
	import EyeIcon from '@iconify-svelte/lucide/eye';
	import EyeOffIcon from '@iconify-svelte/lucide/eye-off';
	import type { HTMLInputAttributes } from 'svelte/elements';

	// A password field with a button to show what's typed, e.g. to check it on a phone. Give it a
	// label of its own with `for` and `id`, rather than wrapping it in one, so the button's name
	// doesn't become part of the field's.

	let {
		value = $bindable(''),
		...rest
	}: Omit<HTMLInputAttributes, 'type' | 'value'> & { value?: string } = $props();

	let shown = $state(false);
</script>

<span class="passwordInput">
	<input {...rest} type={shown ? 'text' : 'password'} bind:value />
	<button
		type="button"
		class="toggle"
		class:shown
		aria-label={shown ? 'Hide password' : 'Show password'}
		aria-pressed={shown}
		onclick={() => (shown = !shown)}
	>
		{#if shown}
			<EyeIcon />
		{:else}
			<EyeOffIcon />
		{/if}
	</button>
</span>

<style>
	.passwordInput {
		position: relative;
		display: flex;
		min-width: 0;

		input {
			flex: 1;
			min-width: 0;
			/* Room for the button, which is on top of the field. */
			padding-right: 2.25em;
		}
	}

	.toggle {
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
		&.shown {
			opacity: 1;
		}

		:global(svg) {
			width: 1.25em;
			height: 1.25em;
		}
	}
</style>
