<script lang="ts">
	import { getContext } from 'svelte';
	import CloseIcon from '@iconify-svelte/lucide/x';
	import Button from '../components/Button.svelte';
	import type { NotePermission } from '../Database';
	import { updateSyncedSettings, type SyncedSettings } from '../settings/SyncedSettings';
	import type { RuntimeUser } from '#lib/types.js';
	import type { NoteStore } from './NoteStore.svelte';
	import { suggestSharedWith, withoutSharedWith, withSharedWith } from './SharedWith';
	import { listShares, shareNote, unshareNote, type NoteShare } from './Sharing';

	let {
		noteId,
		noteKey
	}: {
		noteId: string;
		/** The decrypted key of the note, which is encrypted again for each recipient. */
		noteKey: Uint8Array;
	} = $props();

	const user = getContext<() => RuntimeUser>('user')();
	const store = getContext<() => NoteStore>('notes')();

	let shares = $state<NoteShare[] | null>(null);
	let username = $state('');
	let usernameInput = $state<HTMLInputElement>();
	const suggestions = $derived(
		suggestSharedWith(
			store.settings.sharedWith,
			username,
			(shares ?? []).map((share) => share.username)
		)
	);
	let permission = $state<NotePermission>('edit');
	/** Set while a change is being made, which blocks making another one. */
	let busy = $state(false);
	let loading = $state(false);
	let errorMessage = $state<string | null>(null);

	/** Runs a sharing action, showing its error if it fails, and refreshes the list. */
	async function run(action: () => Promise<unknown>) {
		busy = true;
		errorMessage = null;
		try {
			await action();
			shares = await listShares(noteId);
			return true;
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : 'Unexpected error';
			return false;
		} finally {
			busy = false;
		}
	}

	/**
	 * Loads the list when the popover opens, so it isn't fetched for every
	 * focused note. The form stays usable meanwhile, so typing a username right
	 * away works.
	 */
	export async function load() {
		loading = true;
		errorMessage = null;
		try {
			shares = await listShares(noteId);
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : 'Unexpected error';
		} finally {
			loading = false;
		}
	}

	/** Only a convenience, so sharing doesn't fail when it does. */
	async function updateSharedWith(update: (settings: SyncedSettings) => SyncedSettings) {
		try {
			await updateSyncedSettings(user, update);
		} catch (error) {
			console.warn('Could not save who notes were shared with', error);
		}
	}

	async function onsubmit(event: SubmitEvent) {
		event.preventDefault();
		let recipient = '';
		const shared = await run(async () => {
			recipient = await shareNote(noteId, noteKey, username, permission);
		});
		// Also when only refreshing the list failed, after sharing it.
		if (recipient) await updateSharedWith((settings) => withSharedWith(settings, recipient));
		if (shared) username = '';
	}

	function pick(name: string) {
		username = name;
		usernameInput?.focus();
	}
</script>

<section>
	<h3>Share</h3>
	<form {onsubmit}>
		<input
			aria-label="Username"
			placeholder="Username"
			autocomplete="off"
			bind:this={usernameInput}
			bind:value={username}
			readonly={busy}
			required
		/>
		<select aria-label="Permission" bind:value={permission} disabled={busy}>
			<option value="edit">Can edit</option>
			<option value="view">Can view</option>
		</select>
		<Button class="sm" type="submit" disabled={busy}>Share</Button>
	</form>

	{#if errorMessage}
		<p class="error">{errorMessage}</p>
	{/if}

	{#if suggestions.length > 0}
		<div class="suggestions" role="group" aria-label="People you shared with before">
			{#each suggestions as name (name)}
				<span class="suggestion">
					<button type="button" class="name" disabled={busy} onclick={() => pick(name)}>
						{name}
					</button>
					<button
						type="button"
						class="forget"
						aria-label={`Don’t suggest ${name} anymore`}
						title="Don’t suggest anymore"
						onclick={() => updateSharedWith((settings) => withoutSharedWith(settings, name))}
					>
						<CloseIcon width="14px" />
					</button>
				</span>
			{/each}
		</div>
	{/if}

	{#if shares === null}
		{#if loading}
			<p>Loading…</p>
		{/if}
	{:else if shares.length === 0}
		<p>Not shared with anyone yet.</p>
	{:else}
		<ul>
			{#each shares as share (share.userId)}
				<li>
					<span>{share.username}</span>
					<select
						aria-label={`Permission of ${share.username}`}
						value={share.permissions}
						disabled={busy}
						onchange={(event) =>
							run(() =>
								shareNote(
									noteId,
									noteKey,
									share.username,
									event.currentTarget.value as NotePermission
								)
							)}
					>
						<option value="edit">Can edit</option>
						<option value="view">Can view</option>
					</select>
					<button
						aria-label={`Stop sharing with ${share.username}`}
						title="Stop sharing"
						disabled={busy}
						onclick={() => run(() => unshareNote(noteId, share.userId))}
					>
						<CloseIcon width="18px" />
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-sm);
		width: min(22rem, 80vw);
		padding: var(--spacing-sm);
	}

	h3 {
		margin: 0;
		font-family: var(--font-family-display);
		font-size: 1.2rem;
	}

	form {
		display: flex;
		gap: var(--spacing-sm);

		input {
			flex: 1;
			min-width: 0;
		}
	}

	p {
		margin: 0;
		font-size: 0.9rem;
		opacity: 0.8;

		&.error {
			color: var(--color-red);
			opacity: 1;
		}
	}

	/* Those that don't fit scroll, so there's room for who the note is shared with. */
	.suggestions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--spacing-xs);
		max-height: 6rem;
		overflow-y: auto;
	}

	.suggestion {
		display: flex;
		max-width: 100%;
		border-radius: 999px;
		background: var(--color-input-background);
		font-size: 0.9rem;

		button {
			cursor: pointer;

			&:hover {
				background-color: #8882;
			}
		}

		.name {
			overflow: hidden;
			padding: var(--spacing-xs) 0 var(--spacing-xs) var(--spacing-md);
			border-radius: 999px 0 0 999px;
			text-overflow: ellipsis;
			white-space: nowrap;
		}

		.forget {
			display: flex;
			flex-shrink: 0;
			align-items: center;
			padding: var(--spacing-xs) var(--spacing-sm);
			border-radius: 0 999px 999px 0;
		}
	}

	ul {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-xs, 0.25rem);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		display: flex;
		align-items: center;
		gap: var(--spacing-sm);

		span {
			flex: 1;
			overflow: hidden;
			text-overflow: ellipsis;
		}

		button {
			display: flex;
			padding: var(--spacing-xs, 0.25rem);
			border-radius: 50%;
			cursor: pointer;

			&:hover {
				background-color: #8882;
			}
		}
	}
</style>
