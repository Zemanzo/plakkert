<script lang="ts">
	import { onMount } from 'svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { ApiError, OfflineError } from '../Api';
	import { WrongPasswordError } from '../auth/Account';
	import { fetchRecoveryKeyCreatedAt } from '../auth/AuthApi';
	import { createRecoveryKey } from '../auth/Recovery';
	import RecoveryKeyShown from '../auth/RecoveryKeyShown.svelte';

	// The recovery key, to set a new password with when the user forgets theirs. Making one needs
	// the password, and a connection, as the server keeps the private key encrypted with it.

	let { username }: { username: string } = $props();
	/** Ties the labels to their fields. */
	const id = $props.id();

	/** When the recovery key was made: null for none, undefined while that isn't known. */
	let createdAt = $state<Date | null | undefined>(undefined);
	let open = $state(false);
	let password = $state('');
	let busy = $state(false);
	let problem = $state<string | null>(null);
	let shownKey = $state<string | null>(null);

	onMount(async () => {
		try {
			createdAt = await fetchRecoveryKeyCreatedAt();
		} catch (error) {
			console.warn('Could not check for a recovery key', error);
			problem = 'This needs a connection to the server.';
		}
	});

	function close() {
		open = false;
		password = '';
		problem = null;
	}

	function messageFor(error: unknown) {
		if (error instanceof WrongPasswordError) return 'The password is wrong.';
		if (error instanceof OfflineError) return 'Making a recovery key needs a connection.';
		if (error instanceof ApiError) {
			if (error.status === 401) return 'You were logged out. Log in again, then try again.';
			if (error.status === 429) return 'Too many attempts. Try again in an hour.';
		}
		return error instanceof Error && error.message.startsWith('Log in again')
			? error.message
			: 'The recovery key couldn’t be made.';
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		problem = null;
		busy = true;
		try {
			shownKey = await createRecoveryKey(password);
			createdAt = new Date();
			close();
		} catch (error) {
			if (!(error instanceof WrongPasswordError)) {
				console.warn('Could not make a recovery key', error);
			}
			problem = messageFor(error);
		} finally {
			busy = false;
		}
	}
</script>

<div class="preferenceItem">
	<div class="recovery">
		<div class="heading">
			<div>
				<h3>Recovery key</h3>
				<p>
					{#if createdAt}
						If you forget your password, set a new one with the recovery key you made on
						{createdAt.toLocaleDateString()}. Lost it? Make a new one: the old one then stops
						working.
					{:else if createdAt === null}
						You don’t have a recovery key yet. Without one, forgetting your password means losing
						your notes.
					{:else}
						If you forget your password, set a new one with your recovery key.
					{/if}
				</p>
			</div>
			{#if !open && !shownKey && createdAt !== undefined}
				<Button
					class="sm"
					onclick={() => {
						open = true;
						problem = null;
					}}
				>
					{createdAt ? 'Replace' : 'Make one'}
				</Button>
			{/if}
		</div>

		{#if shownKey}
			<RecoveryKeyShown recoveryKey={shownKey} {username} ondone={() => (shownKey = null)} />
		{:else if open}
			<form {onsubmit}>
				<input type="text" autocomplete="username" value={username} hidden readonly />
				<div class="field">
					<label for="{id}-1">Your password</label>
					<PasswordInput
						id="{id}-1"
						autocomplete="current-password"
						bind:value={password}
						disabled={busy}
						required
					/>
				</div>
				{#if createdAt}
					<p>Your current recovery key stops working once the new one is made.</p>
				{/if}
				<div class="actions">
					<Button type="submit" class="sm" disabled={busy}>
						{busy ? 'Making…' : 'Make a recovery key'}
					</Button>
					<Button
						type="button"
						class="sm"
						--bg="var(--color-input-background)"
						--text="var(--color-text-primary)"
						disabled={busy}
						onclick={close}
					>
						Cancel
					</Button>
				</div>
			</form>
		{/if}
		{#if problem}
			<p class="error" aria-live="polite">{problem}</p>
		{/if}
	</div>
</div>

<style>
	/* Like the settings' other rows, whose styles are Settings.svelte's own. */
	.preferenceItem {
		display: flex;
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

		p {
			font-size: 0.8rem;
			color: var(--color-text-muted);
			line-height: 1.2;
		}
	}

	.recovery {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		flex: 1;
		padding-bottom: var(--spacing-sm);

		.heading {
			display: flex;
			justify-content: space-between;
			align-items: center;
			gap: var(--spacing-md);
		}

		h3 {
			font-weight: 500;
		}

		form {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-md);
		}

		.field {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-xs);
			max-width: 20rem;
			font-size: 0.85rem;
		}

		.actions {
			display: flex;
			gap: var(--spacing-sm);
		}

		.error {
			color: var(--color-red);
		}
	}
</style>
