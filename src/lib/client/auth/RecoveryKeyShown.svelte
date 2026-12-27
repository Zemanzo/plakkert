<script lang="ts">
	import { resolve } from '$app/paths';
	import Button from '../components/Button.svelte';
	import CopyField from '../components/CopyField.svelte';
	import KeyText from '../components/KeyText.svelte';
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
	<CopyField text={recoveryKey} label="Copy recovery key">
		<KeyText text={recoveryKey} label="Recovery key" />
	</CopyField>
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
			onclick={download}
		>
			Download
		</Button>
		<Button type="button" class="sm" onclick={ondone}>{doneLabel}</Button>
	</div>
</div>

<style>
	.recoveryKeyShown {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);

		p {
			font-size: 0.85rem;
			line-height: 1.3;
		}

		.actions {
			display: flex;
			flex-wrap: wrap;
			gap: var(--spacing-sm);
		}
	}
</style>
