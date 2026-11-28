<script lang="ts">
	import { resolve } from '$app/paths';
	import Button from '../components/Button.svelte';
	import { downloadBlob } from '../serialization/TextAndMarkdown';

	// A new recovery key, shown once: it isn't kept anywhere the user could see it again. They
	// copy it, download it or write it down, and confirm that they did.

	let {
		recoveryKey,
		username,
		doneLabel = 'I’ve saved it',
		ondone
	}: {
		recoveryKey: string;
		username: string;
		doneLabel?: string;
		ondone: () => unknown;
	} = $props();

	let copied = $state(false);
	let problem = $state<string | null>(null);

	async function copy() {
		problem = null;
		try {
			await navigator.clipboard.writeText(recoveryKey);
			copied = true;
		} catch (error) {
			console.warn('Could not copy the recovery key', error);
			problem = 'It couldn’t be copied. Select it and copy it yourself, or download it.';
		}
	}

	function download() {
		const recoverUrl = new URL(resolve('/recover'), location.origin).href;
		const text = [
			'Plakkert recovery key',
			'',
			`Username: ${username}`,
			`Recovery key: ${recoveryKey}`,
			`Made on: ${new Date().toLocaleString()}`,
			'',
			`If you forget your password, set a new one with this key at ${recoverUrl}`,
			'Keep it somewhere safe: anyone with this key can read your notes.',
			''
		].join('\n');
		downloadBlob(
			new Blob([text], { type: 'text/plain;charset=utf-8' }),
			`Plakkert recovery key ${username}.txt`
		);
	}
</script>

<div class="recoveryKeyShown">
	<output class="key" aria-label="Recovery key">{recoveryKey}</output>
	<p>
		If you forget your password, this key is the only way back into your notes. Save it somewhere
		safe, apart from your password: in a password manager, or on paper. Anyone who has it can read
		your notes. It’s shown only now.
	</p>
	<div class="actions">
		<Button
			type="button"
			class="sm"
			--bg="var(--color-input-background)"
			--text="var(--color-text-primary)"
			onclick={copy}
		>
			{copied ? 'Copied' : 'Copy'}
		</Button>
		<Button
			type="button"
			class="sm"
			--bg="var(--color-input-background)"
			--text="var(--color-text-primary)"
			onclick={download}
		>
			Download
		</Button>
		<Button type="button" class="sm" onclick={ondone}>{doneLabel}</Button>
	</div>
	{#if problem}
		<p class="error" aria-live="polite">{problem}</p>
	{/if}
</div>

<style>
	.recoveryKeyShown {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);

		.key {
			display: block;
			padding: var(--spacing-md);
			border-radius: var(--radius-md);
			background: var(--color-input-background);
			color: var(--color-text-primary);
			font-family: ui-monospace, monospace;
			font-size: 1.1rem;
			letter-spacing: 0.05em;
			text-align: center;
			overflow-wrap: anywhere;
			user-select: all;
		}

		p {
			font-size: 0.85rem;
			line-height: 1.3;
		}

		.actions {
			display: flex;
			flex-wrap: wrap;
			gap: var(--spacing-sm);
		}

		.error {
			color: var(--color-red);
		}
	}
</style>
