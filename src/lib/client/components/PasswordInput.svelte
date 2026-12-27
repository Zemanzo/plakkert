<script lang="ts">
	import EyeIcon from '@iconify-svelte/lucide/eye';
	import EyeOffIcon from '@iconify-svelte/lucide/eye-off';
	import type { HTMLInputAttributes } from 'svelte/elements';
	import FieldButton from './FieldButton.svelte';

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
	<FieldButton
		aria-label={shown ? 'Hide password' : 'Show password'}
		aria-pressed={shown}
		onclick={() => (shown = !shown)}
	>
		{#if shown}
			<EyeIcon />
		{:else}
			<EyeOffIcon />
		{/if}
	</FieldButton>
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
</style>
