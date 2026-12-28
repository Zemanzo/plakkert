<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { getUnlockedSession } from '#lib/client/auth/Session.js';
	import { toasts } from '#lib/client/components/ToastStore.svelte.js';
	import {
		saveSharedNote,
		sharedNoteContent,
		takeSharedContent
	} from '#lib/client/share/SharedNote.js';

	// Where the service worker sends the browser after something was shared into the app.

	let problem = $state<string | null>(null);

	async function receive() {
		const id = page.url.searchParams.get('id');
		const shared = id ? await takeSharedContent(id) : null;
		if (!shared) {
			problem = 'What you shared didn’t arrive. Please share it again.';
			return;
		}
		const content = sharedNoteContent(shared);
		if (!content) {
			problem = 'There was no text or link in what you shared.';
			return;
		}
		const username = await saveSharedNote(content);
		if (username === null) {
			problem = 'Log in on this device first, then share it again.';
			return;
		}
		if (getUnlockedSession()) {
			toasts.show('Saved as a new note.');
			await goto(resolve('/(notes)'), { replace: true });
		} else {
			toasts.show(`Saved as a new note for ${username}. Log in to see it.`);
			await goto(resolve('/login'), { replace: true });
		}
	}

	onMount(() => {
		receive().catch((error) => {
			console.error('Could not save what was shared', error);
			problem = 'What you shared couldn’t be saved. Please share it again.';
		});
	});
</script>

{#if problem}
	<div class="problem">
		<p role="alert">{problem}</p>
		<p><a href={resolve('/(notes)')}>Open Plakkert</a></p>
	</div>
{/if}

<style>
	.problem {
		display: flex;
		flex-direction: column;
		gap: var(--spacing-md);
		margin: 2em auto;
		padding: 0 var(--spacing-lg);
		text-align: center;
		font-size: 1.1rem;
	}

	a {
		text-decoration: underline;
	}
</style>
