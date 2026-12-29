<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import AnchoredDialog from '../components/AnchoredDialog.svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { toasts } from '../components/ToastStore.svelte';
	import { ApiError, OfflineError } from '../Api';
	import { deleteAccount, WrongPasswordError } from '../auth/Account';

	// Deleting the account can't be undone, so it asks for the password rather than only to confirm.
	// The form opens in a dialog, so the settings don't change size (see Settings.svelte).

	let { username }: { username: string } = $props();
	/** Ties the label to its field, and the dialog to its button. */
	const id = $props.id();
	const anchor = `--delete-account-${id}`;

	let open = $state(false);
	let password = $state('');
	let busy = $state(false);
	let problem = $state<string | null>(null);

	function start() {
		password = '';
		problem = null;
		open = true;
	}

	function messageFor(error: unknown) {
		if (error instanceof WrongPasswordError) return 'The password is wrong.';
		if (error instanceof OfflineError) return 'Deleting your account needs a connection.';
		if (error instanceof ApiError) {
			if (error.status === 401) return 'You were logged out. Log in again, then try again.';
			if (error.code === 'PASSWORD_CHANGED') {
				return 'Your password was just changed on another device. Try again with that one.';
			}
			if (error.status === 429) return 'Too many attempts. Try again in an hour.';
		}
		return 'Your account couldn’t be deleted.';
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		problem = null;
		busy = true;
		try {
			const { deviceCleared } = await deleteAccount(password);
			toasts.show(
				deviceCleared
					? 'Your account was deleted.'
					: 'Your account was deleted, but this device couldn’t be cleared. Clear this site’s data in your browser.'
			);
			await goto(resolve('/login'), { replace: true });
		} catch (error) {
			if (!(error instanceof WrongPasswordError))
				console.warn('Could not delete the account', error);
			problem = messageFor(error);
		} finally {
			busy = false;
		}
	}
</script>

<div class="preferenceItem">
	<div>
		<h3>Delete account</h3>
	</div>
	<Button class="sm" --bg="var(--color-red)" style="anchor-name: {anchor}" onclick={start}>
		Delete
	</Button>

	<AnchoredDialog {anchor} bind:open title="Delete your account" dismissible={!busy}>
		<form {onsubmit}>
			<p>
				This deletes your account and all your notes for good, from the server and from this device.
				Nobody can bring them back. To keep your notes, make a backup or export them first.
			</p>
			<p>
				Notes you shared are deleted for the people you shared them with too. Notes others shared
				with you stay theirs.
			</p>
			<!-- For password managers, so they fill in the password of the right account. -->
			<input type="text" autocomplete="username" value={username} hidden readonly />
			<div class="field">
				<label for="{id}-password">Your password</label>
				<PasswordInput
					id="{id}-password"
					autocomplete="current-password"
					bind:value={password}
					disabled={busy}
					required
				/>
			</div>
			{#if problem}
				<p class="error" aria-live="polite">{problem}</p>
			{/if}
			<div class="actions">
				<Button
					type="button"
					class="sm"
					--bg="var(--color-input-background)"
					--text="var(--color-text-primary)"
					disabled={busy}
					onclick={() => (open = false)}
				>
					Cancel
				</Button>
				<Button type="submit" class="sm" --bg="var(--color-red)" disabled={busy}>
					{busy ? 'Deleting…' : 'Delete account'}
				</Button>
			</div>
		</form>
	</AnchoredDialog>
</div>

<style>
	/* Like the settings' other rows, whose styles are Settings.svelte's own. */
	.preferenceItem {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: var(--spacing-md);
		min-height: 3rem;
		padding: var(--spacing-sm) var(--spacing-md);
		background-color: #fff1;

		&:nth-child(2) {
			border-radius: var(--radius-md) var(--radius-md) 0 0;
		}
		&:last-child {
			border-radius: 0 0 var(--radius-md) var(--radius-md);
		}
		&:nth-child(2):last-child {
			border-radius: var(--radius-md);
		}

		h3 {
			font-weight: 500;
		}
	}
</style>
