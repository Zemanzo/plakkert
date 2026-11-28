<script lang="ts">
	import { onMount } from 'svelte';
	import AnchoredDialog from '../components/AnchoredDialog.svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { ApiError, OfflineError } from '../Api';
	import { WrongPasswordError } from '../auth/Account';
	import { fetchRecoveryKeyCreatedAt } from '../auth/AuthApi';
	import { createRecoveryKey } from '../auth/Recovery';
	import RecoveryKeyShown from '../auth/RecoveryKeyShown.svelte';

	// The recovery key, to set a new password with when the user forgets theirs. Making one needs
	// the password, and a connection, as the server keeps the private key encrypted with it. That
	// happens in a dialog, and the row takes the room of its longest description, so the settings
	// don't change size (see Settings.svelte).

	let { username }: { username: string } = $props();
	/** Ties the label to its field, and the dialog to its button. */
	const id = $props.id();
	const anchor = `--recovery-${id}`;

	/** When the recovery key was made: null for none, undefined while that isn't known. */
	let createdAt = $state<Date | null | undefined>(undefined);
	let loadProblem = $state(false);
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
			loadProblem = true;
		}
	});

	function start() {
		password = '';
		problem = null;
		shownKey = null;
		open = true;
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
			password = '';
		} catch (error) {
			if (!(error instanceof WrongPasswordError)) {
				console.warn('Could not make a recovery key', error);
			}
			problem = messageFor(error);
		} finally {
			busy = false;
		}
	}

	const view = $derived(
		loadProblem ? 'offline' : createdAt ? 'made' : createdAt === null ? 'none' : 'loading'
	);
</script>

<div class="preferenceItem">
	<div>
		<h3>Recovery key</h3>
		<div class="alternatives">
			<p class:inactive={view !== 'made'}>
				<!-- With today's date while there's none, to take the same room as once there is. -->
				If you forget your password, set a new one with the recovery key you made on
				{(createdAt ?? new Date()).toLocaleDateString()}. Lost it? Make a new one: the old one then
				stops working.
			</p>
			<p class:inactive={view !== 'none'}>
				You don’t have a recovery key yet. Without one, forgetting your password means losing your
				notes.
			</p>
			<p class:inactive={view !== 'loading'}>
				If you forget your password, set a new one with your recovery key.
			</p>
			<p class:inactive={view !== 'offline'} class="error">
				This needs a connection to the server.
			</p>
		</div>
	</div>
	<div class="alternatives">
		<Button
			class="sm {view === 'made' ? '' : 'inactive'}"
			style="anchor-name: {view === 'made' ? anchor : 'none'}"
			onclick={start}
		>
			Replace
		</Button>
		<Button
			class="sm {view === 'none' ? '' : 'inactive'}"
			style="anchor-name: {view === 'none' ? anchor : 'none'}"
			onclick={start}
		>
			Make one
		</Button>
	</div>

	<AnchoredDialog
		{anchor}
		bind:open
		title={shownKey ? 'Your new recovery key' : 'Make a recovery key'}
		dismissible={!busy && !shownKey}
	>
		{#if shownKey}
			<RecoveryKeyShown recoveryKey={shownKey} {username} ondone={() => (open = false)} />
		{:else}
			<form {onsubmit}>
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
				{#if createdAt}
					<p>Your current recovery key stops working once the new one is made.</p>
				{/if}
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
						{busy ? 'Making…' : 'Make a recovery key'}
					</Button>
				</div>
			</form>
		{/if}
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

		> div > .alternatives > p {
			font-size: 0.8rem;
			color: var(--color-text-muted);
			line-height: 1.2;

			&.error {
				color: var(--color-red);
			}
		}

		h3 {
			font-weight: 500;
		}
	}
</style>
