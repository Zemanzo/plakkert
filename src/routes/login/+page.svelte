<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import {
		confirmRecoveryKeySaved,
		login,
		takeKeyUpgradeNotice,
		TwoFactorRequiredError,
		type KeyUpgradeNotice
	} from '#lib/client/auth/Account.js';
	import RecoveryKeyShown from '#lib/client/auth/RecoveryKeyShown.svelte';
	import TwoFactorStep from '#lib/client/auth/TwoFactorStep.svelte';
	import {
		afterLogin,
		getLastUsername,
		getUnlockedSession,
		hasUnsavedRecoveryKey
	} from '#lib/client/auth/Session.js';
	import { page } from '$app/state';
	import Button from '#lib/client/components/Button.svelte';
	import PasswordInput from '#lib/client/components/PasswordInput.svelte';
	import { toasts } from '#lib/client/components/ToastStore.svelte.js';
	import { fetchRecoveryKeyCreatedAt } from '#lib/client/auth/AuthApi.js';

	let username = $state(getLastUsername());
	let password = $state('');
	let loading = $state(false);
	let errorMessage = $state<string | null>(null);
	/** Set when the password was right, and the account wants a code from the authenticator app. */
	let needsCode = $state(false);
	/** Set when the account's encryption was upgraded while logging in, and there's a new recovery
	 * key to show before opening the app. */
	let upgradeNotice = $state<(KeyUpgradeNotice & { recoveryKey: string }) | null>(null);

	/** Accounts from before there were recovery keys don't have one; remind them now and then. */
	async function remindOfRecoveryKey() {
		try {
			if ((await fetchRecoveryKeyCreatedAt()) !== null) return;
		} catch {
			return; // Offline: there's no making one now anyway.
		}
		toasts.show('You have no recovery key yet, to get back in if you forget your password.', {
			label: 'Make one',
			run: () => goto(resolve('/settings'))
		});
	}

	/** For a count that isn't known, null: they were all disconnected, if there were any. */
	const appsMessage = (count: number | null) =>
		count === null
			? 'Any apps connected to your notes were disconnected: connect them again.'
			: count === 1
				? 'The app connected to your notes was disconnected: connect it again.'
				: `The ${count} apps connected to your notes were disconnected: connect them again.`;

	async function openApp() {
		const notice = takeKeyUpgradeNotice();
		if (notice?.recoveryKey) {
			upgradeNotice = { ...notice, recoveryKey: notice.recoveryKey };
			return;
		}
		if (notice && notice.appsDisconnected !== 0) {
			toasts.show(`Your notes’ encryption was upgraded. ${appsMessage(notice.appsDisconnected)}`);
		}
		await continueToApp();
	}

	// After a reload while the new recovery key was shown: it's shown again until it's saved.
	onMount(() => {
		if (getUnlockedSession() && hasUnsavedRecoveryKey()) void openApp();
	});

	async function savedRecoveryKey() {
		confirmRecoveryKeySaved();
		await continueToApp();
	}

	async function continueToApp() {
		void remindOfRecoveryKey();
		// Back to an MCP client's sign-in, if that's where the user came from.
		const next = afterLogin(page.url.searchParams.get('next'));
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- checked by afterLogin
		await goto(next ?? resolve('/(notes)'), { replace: true });
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		loading = true;
		errorMessage = null;
		try {
			await login(username, password);
			await openApp();
		} catch (error) {
			if (error instanceof TwoFactorRequiredError) {
				needsCode = true;
				return;
			}
			console.error('Login failed', error);
			errorMessage = error instanceof Error ? error.message : 'Unexpected error';
		} finally {
			loading = false;
		}
	}
</script>

{#if upgradeNotice}
	<div class="upgraded">
		<h2>Your notes’ encryption was upgraded</h2>
		<p>
			Future quantum computers can’t break it either. Your old recovery key no longer works. This is
			your new one:
		</p>
		{#if upgradeNotice.appsDisconnected !== 0}
			<p>{appsMessage(upgradeNotice.appsDisconnected)}</p>
		{/if}
		<RecoveryKeyShown
			recoveryKey={upgradeNotice.recoveryKey}
			{username}
			doneLabel="I’ve saved it, open my notes"
			ondone={savedRecoveryKey}
		/>
	</div>
{:else if needsCode}
	<TwoFactorStep
		{username}
		{password}
		onloggedin={openApp}
		onrestart={(message) => {
			needsCode = false;
			password = '';
			errorMessage = message ?? null;
		}}
	/>
{:else}
	<form {onsubmit}>
		<label for="username"> Username </label>
		<input
			id="username"
			name="username"
			autocomplete="username"
			bind:value={username}
			disabled={loading}
			required
		/>
		<label for="password"> Password </label>
		<PasswordInput
			id="password"
			name="password"
			autocomplete="current-password"
			bind:value={password}
			disabled={loading}
			required
		/>
		<Button type="submit" disabled={loading} class="submitButton">Login</Button>
	</form>
	{#if !loading && errorMessage}
		<p>{errorMessage}</p>
	{/if}
	<p class="forgot"><a href={resolve('/recover')}>Forgot your password?</a></p>
{/if}

<style>
	form {
		margin: 2em auto;
		display: grid;
		grid-template-columns: min-content 1fr;
		grid-auto-rows: min-content;

		gap: 0.5em;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		font-family: var(--font-family-display);
		font-size: 1.3rem;

		:global(.submitButton) {
			grid-column: 1 / -1;
			width: 50%;
			justify-self: center;
		}
	}

	label {
		text-align: right;
	}

	p {
		font-family: var(--font-family-display);
		font-size: 1.3rem;
		color: var(--color-red);
		text-align: center;
	}

	.upgraded {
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

		p {
			font-family: inherit;
			font-size: inherit;
			color: inherit;
			text-align: start;
		}
	}

	.forgot {
		font-size: 1rem;
		color: var(--color-text-muted);

		a {
			text-decoration: underline;
		}
	}
</style>
