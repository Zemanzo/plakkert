<script lang="ts">
	import { onMount } from 'svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { confirmation } from '../components/Confirmation.svelte';
	import { ApiError, OfflineError } from '../Api';
	import { WrongPasswordError } from '../auth/Account';
	import {
		confirmTwoFactor,
		isTwoFactorEnabled,
		newBackupCodes,
		startTwoFactor,
		turnOffTwoFactor,
		WrongSetupCodeError
	} from '../auth/TwoFactor';
	import { downloadBlob } from '../serialization/TextAndMarkdown';

	// Optional two-factor authentication: logging in on a new device then also needs a code from an
	// authenticator app, or a backup code. Changing it needs the password, and a connection.

	let { username }: { username: string } = $props();
	/** Ties the labels to their fields. */
	const id = $props.id();

	/** Null while that isn't known, e.g. offline. */
	let enabled = $state<boolean | null>(null);
	/** What the password is asked for. */
	let action = $state<'start' | 'backupCodes' | 'turnOff' | null>(null);
	let password = $state('');
	/** While setting it up: what the app needs, and the code it gives back. */
	let setup = $state<{ qr: string; secret: string; backupCodes: string[] } | null>(null);
	let code = $state('');
	/** Backup codes to show once, after setting it up or making new ones. */
	let shownCodes = $state<string[] | null>(null);
	let busy = $state(false);
	let problem = $state<string | null>(null);

	onMount(async () => {
		try {
			enabled = await isTwoFactorEnabled();
		} catch (error) {
			console.warn('Could not check two-factor authentication', error);
			problem = 'This needs a connection to the server.';
		}
	});

	function reset() {
		action = null;
		password = code = '';
		setup = null;
		problem = null;
	}

	function messageFor(error: unknown) {
		if (error instanceof WrongPasswordError || error instanceof WrongSetupCodeError) {
			return error.message;
		}
		if (error instanceof OfflineError) return 'This needs a connection.';
		if (error instanceof ApiError) {
			if (error.status === 401) return 'You were logged out. Log in again, then try again.';
			if (error.status === 429) return 'Too many attempts. Wait a minute, then try again.';
		}
		return 'Something went wrong. Try again.';
	}

	async function run(task: () => Promise<void>) {
		busy = true;
		problem = null;
		try {
			await task();
		} catch (error) {
			if (!(error instanceof WrongPasswordError || error instanceof WrongSetupCodeError)) {
				console.warn('Two-factor authentication failed', error);
			}
			problem = messageFor(error);
		} finally {
			busy = false;
		}
	}

	async function qrCode(link: string) {
		// Only loaded for this, rather than with the settings.
		const { renderSVG } = await import('uqr');
		return renderSVG(link, { border: 3, pixelSize: 6, whiteColor: '#fff', blackColor: '#000' });
	}

	function onPasswordSubmit(event: SubmitEvent) {
		event.preventDefault();
		run(async () => {
			if (action === 'start') {
				const { link, secret, backupCodes } = await startTwoFactor(password);
				setup = { qr: await qrCode(link), secret, backupCodes };
			} else if (action === 'backupCodes') {
				shownCodes = await newBackupCodes(password);
			} else if (action === 'turnOff') {
				const confirmed = await confirmation.ask({
					title: 'Turn off two-factor authentication?',
					message: 'Logging in will need only your password again. Your backup codes stop working.',
					confirmLabel: 'Turn off',
					danger: true
				});
				if (!confirmed) return;
				await turnOffTwoFactor(password);
				enabled = false;
			}
			action = null;
			password = '';
		});
	}

	function onCodeSubmit(event: SubmitEvent) {
		event.preventDefault();
		run(async () => {
			await confirmTwoFactor(code);
			shownCodes = setup!.backupCodes;
			enabled = true;
			reset();
		});
	}

	/** The secret in groups of 4, as most apps take it with or without spaces. */
	const grouped = (secret: string) => secret.match(/.{1,4}/g)?.join(' ') ?? secret;

	function downloadCodes(codes: string[]) {
		const text = [
			'Plakkert backup codes',
			'',
			`Username: ${username}`,
			`Made on: ${new Date().toLocaleString()}`,
			'',
			'Each code logs you in once, instead of a code from your authenticator app.',
			'',
			...codes,
			''
		].join('\n');
		downloadBlob(
			new Blob([text], { type: 'text/plain;charset=utf-8' }),
			`Plakkert backup codes ${username}.txt`
		);
	}

	const passwordLabels = {
		start: 'Set up',
		backupCodes: 'Make new backup codes',
		turnOff: 'Turn off'
	};
</script>

<div class="preferenceItem">
	<div class="twoFactor">
		<div class="heading">
			<div>
				<h3>Two-factor authentication</h3>
				<p>
					{#if enabled}
						On: logging in on another device also needs a code from your authenticator app.
					{:else}
						Logging in on another device then also needs a code from an authenticator app, so your
						password alone isn’t enough.
					{/if}
				</p>
			</div>
			{#if enabled === false && !action && !setup && !shownCodes}
				<Button class="sm" onclick={() => (action = 'start')}>Set up</Button>
			{/if}
		</div>

		{#if shownCodes}
			<div class="codes">
				<p>
					Your backup codes, for when you lose your authenticator app. Each one logs you in once.
					Save them somewhere safe: they’re shown only now.
				</p>
				<ul aria-label="Backup codes">
					{#each shownCodes as backupCode (backupCode)}
						<li>{backupCode}</li>
					{/each}
				</ul>
				<div class="actions">
					<Button
						type="button"
						class="sm"
						--bg="var(--color-input-background)"
						--text="var(--color-text-primary)"
						onclick={() => downloadCodes(shownCodes!)}
					>
						Download
					</Button>
					<Button type="button" class="sm" onclick={() => (shownCodes = null)}>
						I’ve saved them
					</Button>
				</div>
			</div>
		{:else if setup}
			<form class="setup" onsubmit={onCodeSubmit}>
				<p>Scan this with your authenticator app, such as Aegis, 2FAS or Google Authenticator:</p>
				<div class="qr" role="img" aria-label="QR code for your authenticator app">
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- an SVG made here from the link -->
					{@html setup.qr}
				</div>
				<p>Or type in this key instead:</p>
				<output class="secret" aria-label="Key for your authenticator app">
					{grouped(setup.secret)}
				</output>
				<label>
					Then enter the code it shows
					<input
						inputmode="numeric"
						autocomplete="one-time-code"
						bind:value={code}
						disabled={busy}
						required
					/>
				</label>
				<div class="actions">
					<Button type="submit" class="sm" disabled={busy}>
						{busy ? 'Checking…' : 'Turn on'}
					</Button>
					<Button
						type="button"
						class="sm"
						--bg="var(--color-input-background)"
						--text="var(--color-text-primary)"
						disabled={busy}
						onclick={reset}
					>
						Cancel
					</Button>
				</div>
			</form>
		{:else if action}
			<form onsubmit={onPasswordSubmit}>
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
				<div class="actions">
					<Button type="submit" class="sm" disabled={busy}>
						{busy ? 'Checking…' : passwordLabels[action]}
					</Button>
					<Button
						type="button"
						class="sm"
						--bg="var(--color-input-background)"
						--text="var(--color-text-primary)"
						disabled={busy}
						onclick={reset}
					>
						Cancel
					</Button>
				</div>
			</form>
		{:else if enabled}
			<div class="actions">
				<Button
					class="sm"
					--bg="var(--color-input-background)"
					--text="var(--color-text-primary)"
					onclick={() => (action = 'backupCodes')}
				>
					New backup codes
				</Button>
				<Button
					class="sm"
					--bg="var(--color-input-background)"
					--text="var(--color-text-primary)"
					onclick={() => (action = 'turnOff')}
				>
					Turn off
				</Button>
			</div>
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

	.twoFactor {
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

		form,
		.codes {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-md);

			p {
				color: var(--color-text-primary);
			}
		}

		label,
		.field {
			display: flex;
			flex-direction: column;
			gap: var(--spacing-xs);
			max-width: 20rem;
			font-size: 0.85rem;
		}

		.qr {
			align-self: flex-start;
			width: 12rem;
			line-height: 0;

			:global(svg) {
				width: 100%;
				height: auto;
				border-radius: var(--radius-md);
			}
		}

		.secret {
			align-self: flex-start;
			padding: var(--spacing-sm) var(--spacing-md);
			border-radius: var(--radius-md);
			background: var(--color-input-background);
			font-family: ui-monospace, monospace;
			overflow-wrap: anywhere;
			user-select: all;
		}

		ul {
			display: grid;
			grid-template-columns: repeat(2, max-content);
			gap: var(--spacing-xs) var(--spacing-xl);
			font-family: ui-monospace, monospace;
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
