<script lang="ts">
	import CloudAlertIcon from '@iconify-svelte/lucide/cloud-alert';
	import CloudCheckIcon from '@iconify-svelte/lucide/cloud-check';
	import CloudOffIcon from '@iconify-svelte/lucide/cloud-off';
	import CloudUploadIcon from '@iconify-svelte/lucide/cloud-upload';
	import RefreshIcon from '@iconify-svelte/lucide/refresh-cw';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { logout } from '../auth/Account';
	import { syncEngine } from './Sync.svelte';

	const pending = $derived(syncEngine.pendingChanges);
	const unsynced = $derived(pending === 1 ? '1 unsynced change' : `${pending} unsynced changes`);

	const label = $derived.by(() => {
		switch (syncEngine.status) {
			case 'syncing':
				return 'Syncing…';
			case 'offline':
				return pending ? `Offline · ${unsynced}` : 'Offline';
			case 'signed-out':
				return 'Not syncing: log in again';
			case 'outdated-keys':
				return 'Log in again to keep syncing';
			case 'error':
				return 'Sync failed';
			default:
				return pending ? unsynced : 'Synced';
		}
	});

	const outdatedKeys = $derived(syncEngine.status === 'outdated-keys');
	const hasProblem = $derived(
		syncEngine.status === 'error' || syncEngine.status === 'signed-out' || outdatedKeys
	);

	/** The account's keys were replaced on another device: logging in again gets them here. */
	async function onclick() {
		if (!outdatedKeys) return syncEngine.retry();
		await logout();
		await goto(resolve('/login'), { replace: true });
	}
</script>

<!-- On narrow screens only the icon is shown; the label stays available to screen readers and as
     a tooltip. -->
<button
	class="syncStatus"
	class:hasProblem
	title={outdatedKeys ? label : `${label} · Sync now`}
	{onclick}
>
	{#if syncEngine.status === 'syncing'}
		<RefreshIcon class="spinning" width="20px" aria-hidden="true" />
	{:else if syncEngine.status === 'offline'}
		<CloudOffIcon width="20px" aria-hidden="true" />
	{:else if hasProblem}
		<CloudAlertIcon width="20px" aria-hidden="true" />
	{:else if pending}
		<CloudUploadIcon width="20px" aria-hidden="true" />
	{:else}
		<CloudCheckIcon width="20px" aria-hidden="true" />
	{/if}
	<span class="label">{label}</span>
</button>

<style>
	.syncStatus {
		/* A fixed width, so a changing label doesn't move what's next to it. Longer labels are cut
		   off, and shown in full in the tooltip. */
		flex: none;
		width: 11rem;
		display: inline-flex;
		align-items: center;
		gap: var(--spacing-sm);
		padding: var(--spacing-sm) var(--spacing-md);
		border-radius: var(--radius-lg);
		font-size: 0.9rem;
		white-space: nowrap;
		color: var(--color-text-primary);
		opacity: 0.7;
		cursor: pointer;

		&:hover {
			opacity: 1;
			background-color: #8882;
		}

		&.hasProblem {
			color: var(--color-red);
			opacity: 1;
		}
	}

	.syncStatus :global(svg) {
		flex-shrink: 0;
	}

	.label {
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.syncStatus :global(.spinning) {
		animation: spin 1s linear infinite;
	}

	@keyframes spin {
		to {
			transform: rotate(360deg);
		}
	}

	@media (max-width: 600px) {
		.syncStatus {
			width: auto;
		}

		.label {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip-path: inset(50%);
			white-space: nowrap;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.syncStatus :global(.spinning) {
			animation: none;
		}
	}
</style>
