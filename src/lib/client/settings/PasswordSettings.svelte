<script lang="ts">
	import AnchoredDialog from '../components/AnchoredDialog.svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { toasts } from '../components/ToastStore.svelte';
	import { ApiError, OfflineError } from '../Api';
	import { changeAccountPassword, WrongPasswordError } from '../auth/Account';

	// Changing the password needs the current one: it's what the private key is encrypted with.
	// Nobody else can decrypt the private key, so a forgotten password can only be replaced with
	// the recovery key; see RecoveryKeySettings. The form opens in a dialog, so the settings don't
	// change size (see Settings.svelte).

	let { username }: { username: string } = $props();
	/** Ties the labels to their fields, and the dialog to its button. */
	const id = $props.id();
	const anchor = `--password-${id}`;

	let open = $state(false);
	let currentPassword = $state('');
	let newPassword = $state('');
	let repeatedPassword = $state('');
	let busy = $state(false);
	let problem = $state<string | null>(null);

	function start() {
		currentPassword = newPassword = repeatedPassword = '';
		problem = null;
		open = true;
	}

	function messageFor(error: unknown) {
		if (error instanceof WrongPasswordError) return 'The current password is wrong.';
		if (error instanceof OfflineError) return 'Changing your password needs a connection.';
		if (error instanceof ApiError) {
			if (error.status === 401) return 'You were logged out. Log in again, then try again.';
			if (error.code === 'PASSWORD_CHANGED') {
				return 'Your password was just changed on another device. Log in again with that one.';
			}
			if (error.status === 429) return 'Too many attempts. Try again in an hour.';
		}
		return 'Your password couldn’t be changed.';
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		problem = null;
		if (newPassword !== repeatedPassword) {
			problem = 'The new passwords don’t match.';
			return;
		}
		if (newPassword === currentPassword) {
			problem = 'The new password is the same as the current one.';
			return;
		}
		busy = true;
		try {
			await changeAccountPassword(currentPassword, newPassword);
			open = false;
			toasts.show(
				'Your password was changed. Other devices need to log in again with the new one.'
			);
		} catch (error) {
			if (!(error instanceof WrongPasswordError))
				console.warn('Could not change the password', error);
			problem = messageFor(error);
		} finally {
			busy = false;
		}
	}
</script>

<div class="preferenceItem">
	<div>
		<h3>Password</h3>
		<p>
			Your password unlocks your notes: not even the server can read them without it. If you forget
			it, only your recovery key can get you back in.
		</p>
	</div>
	<Button class="sm" style="anchor-name: {anchor}" onclick={start}>Change</Button>

	<AnchoredDialog {anchor} bind:open title="Change your password" dismissible={!busy}>
		<form {onsubmit}>
			<!-- For password managers, so they update the password of the right account. -->
			<input type="text" autocomplete="username" value={username} hidden readonly />
			<div class="field">
				<label for="{id}-1">Current password</label>
				<PasswordInput
					id="{id}-1"
					autocomplete="current-password"
					bind:value={currentPassword}
					disabled={busy}
					required
				/>
			</div>
			<div class="field">
				<label for="{id}-2">New password</label>
				<PasswordInput
					id="{id}-2"
					autocomplete="new-password"
					bind:value={newPassword}
					disabled={busy}
					required
				/>
			</div>
			<div class="field">
				<label for="{id}-3">Repeat the new password</label>
				<PasswordInput
					id="{id}-3"
					autocomplete="new-password"
					bind:value={repeatedPassword}
					disabled={busy}
					required
				/>
			</div>
			<p>
				You stay logged in here. Other devices are logged out, and need the new password to log in
				again.
			</p>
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
				<Button type="submit" class="sm" disabled={busy}>
					{busy ? 'Changing…' : 'Change password'}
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

		> div > p {
			font-size: 0.8rem;
			color: var(--color-text-muted);
			line-height: 1.2;
		}

		h3 {
			font-weight: 500;
		}
	}
</style>
