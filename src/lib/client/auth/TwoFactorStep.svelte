<script lang="ts">
	import { OfflineError } from '../Api';
	import Button from '../components/Button.svelte';
	import { loginWithCode, WrongCodeError } from './Account';

	// The second step of logging in to an account with two-factor authentication: a code from the
	// authenticator app, or one of the backup codes for when the app is gone.

	let {
		username,
		password,
		onloggedin,
		onrestart
	}: {
		username: string;
		password: string;
		onloggedin: () => unknown;
		/** Back to logging in with the password, e.g. when the code took too long. */
		onrestart: (message?: string) => unknown;
	} = $props();

	let kind = $state<'totp' | 'backup'>('totp');
	let code = $state('');
	let busy = $state(false);
	let problem = $state<string | null>(null);

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		busy = true;
		problem = null;
		try {
			await loginWithCode(username, password, code, kind);
			await onloggedin();
		} catch (error) {
			if (error instanceof WrongCodeError && error.restart) {
				onrestart(error.message);
				return;
			}
			if (!(error instanceof WrongCodeError)) console.error('Login failed', error);
			problem =
				error instanceof OfflineError
					? 'You need to be online to log in with a code.'
					: error instanceof Error
						? error.message
						: 'Unexpected error';
			code = '';
		} finally {
			busy = false;
		}
	}

	function switchKind() {
		kind = kind === 'totp' ? 'backup' : 'totp';
		code = '';
		problem = null;
	}
</script>

<form class="twoFactor" {onsubmit}>
	{#if kind === 'totp'}
		<label for="code">Code from your authenticator app</label>
		<!-- The code is the only thing to fill in here, right after the password. -->
		<!-- svelte-ignore a11y_autofocus -->
		<input
			id="code"
			name="code"
			inputmode="numeric"
			autocomplete="one-time-code"
			pattern="[0-9 ]*"
			maxlength="7"
			bind:value={code}
			disabled={busy}
			autofocus
			required
		/>
	{:else}
		<label for="code">One of your backup codes</label>
		<!-- The code is the only thing to fill in here, right after the password. -->
		<!-- svelte-ignore a11y_autofocus -->
		<input
			id="code"
			name="code"
			autocomplete="off"
			autocapitalize="off"
			spellcheck="false"
			bind:value={code}
			disabled={busy}
			autofocus
			required
		/>
	{/if}
	<Button type="submit" disabled={busy} class="submitButton">
		{busy ? 'Logging in…' : 'Log in'}
	</Button>
	{#if problem}
		<p class="error" aria-live="polite">{problem}</p>
	{/if}
	<div class="links">
		<button type="button" disabled={busy} onclick={switchKind}>
			{kind === 'totp' ? 'Lost your app? Use a backup code' : 'Use a code from the app'}
		</button>
		<button type="button" disabled={busy} onclick={() => onrestart()}>Start over</button>
	</div>
</form>

<style>
	.twoFactor {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.5em;
		margin: 2em auto;
		max-width: 24rem;
		font-family: var(--font-family-display);
		font-size: 1.3rem;

		input {
			width: 100%;
			text-align: center;
			font-family: ui-monospace, monospace;
			letter-spacing: 0.1em;
		}

		:global(.submitButton) {
			width: 50%;
		}

		.error {
			color: var(--color-red);
			text-align: center;
		}

		.links {
			display: flex;
			flex-direction: column;
			align-items: center;
			gap: var(--spacing-sm);
			margin-top: var(--spacing-md);
			font-size: 1rem;

			button {
				color: var(--color-text-muted);
				text-decoration: underline;
				cursor: pointer;
			}
		}
	}
</style>
