<script lang="ts">
	import CheckIcon from '@iconify-svelte/lucide/check';
	import CopyIcon from '@iconify-svelte/lucide/copy';
	import { onDestroy, type Snippet } from 'svelte';
	import FieldButton from './FieldButton.svelte';

	// Something to copy, such as a key, that looks like a text field with a button in it to copy it.

	let {
		text,
		label,
		children
	}: {
		/** What's copied, which can differ from how it's shown, e.g. without spaces. */
		text: string;
		/** The button's name, e.g. "Copy key". */
		label: string;
		/** How it's shown. */
		children: Snippet;
	} = $props();

	const COPIED_MS = 2000;

	let copied = $state(false);
	let failed = $state(false);
	let timeout: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(timeout));

	async function copy() {
		clearTimeout(timeout);
		failed = false;
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			timeout = setTimeout(() => (copied = false), COPIED_MS);
		} catch (error) {
			console.warn('Could not copy', error);
			copied = false;
			failed = true;
		}
	}
</script>

<div class="copyField">
	<div class="box">
		{@render children()}
		<FieldButton aria-label={copied ? 'Copied' : label} onclick={copy}>
			{#if copied}
				<CheckIcon />
			{:else}
				<CopyIcon />
			{/if}
		</FieldButton>
	</div>
	{#if failed}
		<p aria-live="polite">It couldn’t be copied. Select it and copy it yourself.</p>
	{/if}
</div>

<style>
	.copyField {
		/* What's in it can adapt to its width, see KeyText.svelte. */
		container-type: inline-size;
	}

	/* Like an input, see base.scss. */
	.box {
		position: relative;
		padding: var(--spacing-md);
		/* Room for the button, which is on top of the field. */
		padding-right: 2.25em;
		border-radius: var(--radius-sm);
		background: var(--color-input-background);
		color: var(--color-text-primary);
		font-family: ui-monospace, monospace;
		font-size: 1rem;
		line-height: 1.5;
		text-align: left;
		overflow-wrap: anywhere;
	}

	p {
		margin-top: var(--spacing-xs);
		font-size: 0.85rem;
		color: var(--color-red);
	}
</style>
