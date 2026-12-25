<script lang="ts">
	import { onMount } from 'svelte';
	import AnchoredDialog from '../components/AnchoredDialog.svelte';
	import Button from '../components/Button.svelte';
	import PasswordInput from '../components/PasswordInput.svelte';
	import { toasts } from '../components/ToastStore.svelte';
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
	// authenticator app, or a backup code. Changing it needs the password, and a connection. That
	// happens in a dialog, so the settings don't change size for it (see Settings.svelte).

	let { username }: { username: string } = $props();
	/** Ties the labels to their fields, and the dialog to its button. */
	const id = $props.id();
	const anchor = `--two-factor-${id}`;

	/** Null while that isn't known, e.g. offline. */
	let enabled = $state<boolean | null>(null);
	let loadProblem = $state(false);

	/** What the dialog shows: the password first, then setting up the app, then backup codes. */
	type Step =
		| { name: 'password' }
		| { name: 'setup'; qr: string; secret: string; backupCodes: string[] }
		| { name: 'codes'; codes: string[] };
	let open = $state(false);
	let step = $state<Step>({ name: 'password' });
	let password = $state('');
	let code = $state('');
	let busy = $state(false);
	let problem = $state<string | null>(null);
	/** Whether what this step shows, the key or the backup codes, was copied. */
	let copied = $state(false);

	onMount(async () => {
		try {
			enabled = await isTwoFactorEnabled();
		} catch (error) {
			console.warn('Could not check two-factor authentication', error);
			loadProblem = true;
		}
	});

	function start() {
		step = { name: 'password' };
		password = code = '';
		problem = null;
		copied = false;
		open = true;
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
		const action = (event.submitter as HTMLButtonElement | null)?.value;
		run(async () => {
			if (action === 'start') {
				const { link, secret, backupCodes } = await startTwoFactor(password);
				step = { name: 'setup', qr: await qrCode(link), secret, backupCodes };
			} else if (action === 'backupCodes') {
				step = { name: 'codes', codes: await newBackupCodes(password) };
			} else if (action === 'turnOff') {
				await turnOffTwoFactor(password);
				enabled = false;
				open = false;
				toasts.show('Two-factor authentication is off. Logging in needs only your password.');
			}
			password = '';
		});
	}

	function onCodeSubmit(event: SubmitEvent) {
		event.preventDefault();
		if (step.name !== 'setup') return;
		const { backupCodes } = step;
		run(async () => {
			await confirmTwoFactor(code);
			enabled = true;
			copied = false;
			step = { name: 'codes', codes: backupCodes };
		});
	}

	/** The secret in groups of 4, as most apps take it with or without spaces. */
	const grouped = (secret: string) => secret.match(/.{1,4}/g)?.join(' ') ?? secret;

	async function copy(text: string) {
		problem = null;
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
		} catch (error) {
			console.warn('Could not copy', error);
			problem = 'It couldn’t be copied. Select it and copy it yourself.';
		}
	}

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

	const view = $derived(
		loadProblem ? 'offline' : enabled ? 'on' : enabled === false ? 'off' : 'loading'
	);
	const titles = {
		password: '',
		setup: 'Set up your authenticator app',
		codes: 'Your backup codes'
	};
	const title = $derived(
		step.name === 'password'
			? enabled
				? 'Two-factor authentication'
				: 'Set up two-factor authentication'
			: titles[step.name]
	);
</script>

<div class="preferenceItem">
	<div>
		<h3>Two-factor authentication</h3>
		{#if view === 'on'}
			<p>Enabled.</p>
		{:else if view === 'offline'}
			<p class="error">This needs a connection to the server.</p>
		{/if}
	</div>
	<div class="alternatives buttons">
		<Button
			class="sm {view === 'off' ? '' : 'inactive'}"
			style="anchor-name: {view === 'off' ? anchor : 'none'}"
			onclick={start}
		>
			Set up
		</Button>
		<Button
			class="sm {view === 'on' ? '' : 'inactive'}"
			style="anchor-name: {view === 'on' ? anchor : 'none'}"
			onclick={start}
		>
			Manage
		</Button>
	</div>

	<AnchoredDialog {anchor} bind:open {title} dismissible={!busy && step.name !== 'codes'}>
		{#if step.name === 'password'}
			<form onsubmit={onPasswordSubmit}>
				<input type="text" autocomplete="username" value={username} hidden readonly />
				{#if enabled}
					<p>
						New backup codes replace the ones you have. Turning it off lets you log in with only
						your password again, and your backup codes stop working.
					</p>
				{/if}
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
					{#if enabled}
						<Button
							type="submit"
							class="sm"
							value="turnOff"
							--bg="var(--color-red)"
							disabled={busy}
						>
							Turn off
						</Button>
						<Button type="submit" class="sm" value="backupCodes" disabled={busy}>
							New backup codes
						</Button>
					{:else}
						<Button type="submit" class="sm" value="start" disabled={busy}>
							{busy ? 'Checking…' : 'Continue'}
						</Button>
					{/if}
				</div>
			</form>
		{:else if step.name === 'setup'}
			<form onsubmit={onCodeSubmit}>
				<p>Scan this with your authenticator app, such as Aegis, 2FAS or Google Authenticator:</p>
				<div class="qr" role="img" aria-label="QR code for your authenticator app">
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- an SVG made here from the link -->
					{@html step.qr}
				</div>
				<p>Or type in this key instead:</p>
				<div class="key">
					<output class="secret" aria-label="Key for your authenticator app">
						{grouped(step.secret)}
					</output>
					<Button
						type="button"
						class="sm"
						--bg="var(--color-input-background)"
						--text="var(--color-text-primary)"
						aria-label={copied ? 'Copied' : 'Copy key'}
						onclick={() => step.name === 'setup' && copy(step.secret)}
					>
						{copied ? 'Copied' : 'Copy'}
					</Button>
				</div>
				<div class="field">
					<label for="{id}-code">Then enter the code it shows</label>
					<input
						id="{id}-code"
						inputmode="numeric"
						autocomplete="one-time-code"
						bind:value={code}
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
					<Button type="submit" class="sm" disabled={busy}>
						{busy ? 'Checking…' : 'Turn on'}
					</Button>
				</div>
			</form>
		{:else}
			<p>
				For when you lose your authenticator app: each one logs you in once. Save them somewhere
				safe, as they’re shown only now.
			</p>
			<ul aria-label="Backup codes">
				{#each step.codes as backupCode (backupCode)}
					<li>{backupCode}</li>
				{/each}
			</ul>
			{#if problem}
				<p class="error" aria-live="polite">{problem}</p>
			{/if}
			<div class="actions">
				<Button
					type="button"
					class="sm"
					--bg="var(--color-input-background)"
					--text="var(--color-text-primary)"
					aria-label={copied ? 'Copied' : 'Copy backup codes'}
					onclick={() => step.name === 'codes' && copy(step.codes.join('\n'))}
				>
					{copied ? 'Copied' : 'Copy'}
				</Button>
				<Button
					type="button"
					class="sm"
					--bg="var(--color-input-background)"
					--text="var(--color-text-primary)"
					onclick={() => step.name === 'codes' && downloadCodes(step.codes)}
				>
					Download
				</Button>
				<Button type="button" class="sm" onclick={() => (open = false)}>I’ve saved them</Button>
			</div>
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

		> div > p {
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

	.qr {
		align-self: center;
		width: 12rem;
		line-height: 0;

		:global(svg) {
			width: 100%;
			height: auto;
			border-radius: var(--radius-md);
		}
	}

	.key {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--spacing-sm);
	}

	.secret {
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
		justify-content: center;
		gap: var(--spacing-xs) var(--spacing-xl);
		font-family: ui-monospace, monospace;
	}

	/* Each button as wide as its own label, not stretched to the longest one. */
	.buttons {
		justify-items: end;
	}
</style>
