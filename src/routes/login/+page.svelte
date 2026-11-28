<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import EyeIcon from '@iconify-svelte/lucide/eye';
	import EyeOffIcon from '@iconify-svelte/lucide/eye-off';
	import { login, TwoFactorRequiredError } from '#lib/client/auth/Account.js';
	import TwoFactorStep from '#lib/client/auth/TwoFactorStep.svelte';
	import { afterLogin, getLastUsername } from '#lib/client/auth/Session.js';
	import { page } from '$app/state';
	import Button from '#lib/client/components/Button.svelte';
	import { toasts } from '#lib/client/components/ToastStore.svelte.js';
	import { fetchRecoveryKeyCreatedAt } from '#lib/client/auth/AuthApi.js';

	let username = $state(getLastUsername());
	let password = $state('');
	let loading = $state(false);
	let errorMessage = $state<string | null>(null);
	let showPassword = $state(false);
	/** Set when the password was right, and the account wants a code from the authenticator app. */
	let needsCode = $state(false);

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

	async function openApp() {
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

{#if needsCode}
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
		<div></div>
		<label for="password"> Password </label>
		<input
			id="password"
			type={showPassword ? 'text' : 'password'}
			name="password"
			autocomplete="current-password"
			bind:value={password}
			disabled={loading}
			required
		/>
		<button
			type="button"
			class="password-toggle"
			onclick={(e) => {
				e.preventDefault();
				showPassword = !showPassword;
			}}
		>
			{#if showPassword}
				<EyeIcon width="32px" />
			{:else}
				<EyeOffIcon width="32px" />
			{/if}
		</button>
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
		grid-template-columns: min-content 1fr min-content;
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

	.forgot {
		font-size: 1rem;
		color: var(--color-text-muted);

		a {
			text-decoration: underline;
		}
	}

	.password-toggle {
		width: 32px;
		height: 32px;
		color: var(--text-color-primary);
		cursor: pointer;
	}

	input[type='password'] ~ .password-toggle {
		opacity: 0.5;
	}
</style>
