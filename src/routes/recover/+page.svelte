<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { login, TwoFactorRequiredError } from '#lib/client/auth/Account.js';
	import TwoFactorStep from '#lib/client/auth/TwoFactorStep.svelte';
	import { recoverAccount, WrongRecoveryKeyError } from '#lib/client/auth/Recovery.js';
	import RecoveryKeyShown from '#lib/client/auth/RecoveryKeyShown.svelte';
	import { getLastUsername } from '#lib/client/auth/Session.js';
	import { ApiError, OfflineError } from '#lib/client/Api.js';
	import Button from '#lib/client/components/Button.svelte';
	import PasswordInput from '#lib/client/components/PasswordInput.svelte';

	// For users who forgot their password: their recovery key unlocks their private key, which is
	// then encrypted with a new password. They get a new recovery key, as the old one was typed in.

	let username = $state(getLastUsername());
	let recoveryKey = $state('');
	let password = $state('');
	let repeatedPassword = $state('');
	let busy = $state(false);
	let errorMessage = $state<string | null>(null);
	/** Once the password is set: the new recovery key, to show before logging in. */
	let newRecoveryKey = $state<string | null>(null);
	/** Set when logging in with the new password needs a code from the authenticator app. */
	let needsCode = $state(false);

	const openNotes = () => goto(resolve('/(notes)'), { replace: true });

	function messageFor(error: unknown) {
		if (error instanceof WrongRecoveryKeyError) return error.message;
		if (error instanceof OfflineError) return 'You need to be online to set a new password.';
		if (error instanceof ApiError) {
			if (error.status === 429) return 'Too many attempts. Try again in an hour.';
			if (error.code === 'RECOVERY_KEY_CHANGED') {
				return 'The recovery key was just used or replaced somewhere else.';
			}
		}
		return error instanceof Error ? error.message : 'Unexpected error';
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		errorMessage = null;
		if (password !== repeatedPassword) {
			errorMessage = 'The new passwords don’t match.';
			return;
		}
		busy = true;
		try {
			newRecoveryKey = await recoverAccount(username, recoveryKey, password);
			recoveryKey = '';
		} catch (error) {
			if (!(error instanceof WrongRecoveryKeyError)) console.error('Recovery failed', error);
			errorMessage = messageFor(error);
		} finally {
			busy = false;
		}
	}

	async function logInWithNewPassword() {
		busy = true;
		errorMessage = null;
		try {
			await login(username, password);
			await openNotes();
		} catch (error) {
			if (error instanceof TwoFactorRequiredError) {
				needsCode = true;
				return;
			}
			console.error('Login failed', error);
			// The password was set, so the login page is the way on from here.
			errorMessage = `Your new password is set, but you couldn’t be logged in: ${messageFor(error)}`;
		} finally {
			busy = false;
		}
	}
</script>

{#if needsCode}
	<!-- The password was set; two-factor authentication still guards logging in. -->
	<TwoFactorStep
		{username}
		{password}
		onloggedin={openNotes}
		onrestart={() => goto(resolve('/login'), { replace: true })}
	/>
{:else if newRecoveryKey}
	<div class="newKey">
		<h2>Your new password is set</h2>
		<p>
			All your devices were logged out: log in again with the new password. Your old recovery key no
			longer works. This is your new one:
		</p>
		<RecoveryKeyShown
			recoveryKey={newRecoveryKey}
			{username}
			doneLabel="I’ve saved it, log in"
			ondone={logInWithNewPassword}
		/>
		{#if errorMessage}
			<p class="error">
				{errorMessage}
				<a href={resolve('/login')}>Log in</a>
			</p>
		{/if}
	</div>
{:else}
	<form {onsubmit}>
		<p class="intro">
			Forgot your password? Set a new one with the recovery key you saved when you made your
			account, or later in the settings.
		</p>
		<label for="username">Username</label>
		<input
			id="username"
			name="username"
			autocomplete="username"
			bind:value={username}
			disabled={busy}
			required
		/>
		<label for="recoveryKey">Recovery key</label>
		<input
			id="recoveryKey"
			name="recoveryKey"
			autocomplete="off"
			autocapitalize="characters"
			spellcheck="false"
			placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
			bind:value={recoveryKey}
			disabled={busy}
			required
		/>
		<label for="password">New password</label>
		<PasswordInput
			id="password"
			name="password"
			autocomplete="new-password"
			bind:value={password}
			disabled={busy}
			required
		/>
		<label for="repeatedPassword">Repeat it</label>
		<PasswordInput
			id="repeatedPassword"
			name="repeatedPassword"
			autocomplete="new-password"
			bind:value={repeatedPassword}
			disabled={busy}
			required
		/>
		<Button type="submit" disabled={busy} class="submitButton">
			{busy ? 'Setting it…' : 'Set new password'}
		</Button>
	</form>
	{#if !busy && errorMessage}
		<p class="error">{errorMessage}</p>
	{/if}
	<p class="back"><a href={resolve('/login')}>Back to logging in</a></p>
{/if}

<style>
	form {
		margin: 2em auto;
		display: grid;
		grid-template-columns: min-content 1fr;
		grid-auto-rows: min-content;
		gap: 0.5em;
		align-items: center;
		max-width: 40rem;
		font-family: var(--font-family-display);
		font-size: 1.3rem;

		.intro {
			grid-column: 1 / -1;
			font-size: 1rem;
			margin-bottom: 0.5em;
		}

		:global(.submitButton) {
			grid-column: 1 / -1;
			width: 50%;
			justify-self: center;
		}
	}

	label {
		text-align: right;
		white-space: nowrap;
	}

	#recoveryKey {
		font-family: ui-monospace, monospace;
		font-size: 1rem;
	}

	.newKey {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		margin: 2em auto;
		max-width: 40rem;
		padding: 0 var(--spacing-lg);

		h2 {
			font-family: var(--font-family-display);
			font-size: 1.5rem;
		}
	}

	p {
		text-align: center;

		&.error {
			font-family: var(--font-family-display);
			font-size: 1.3rem;
			color: var(--color-red);
		}

		a {
			color: inherit;
			text-decoration: underline;
		}
	}

	.back {
		color: var(--color-text-muted);
	}
</style>
