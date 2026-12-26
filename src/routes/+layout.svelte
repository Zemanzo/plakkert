<script lang="ts">
	import './layout.css';
	import Header from '#lib/client/Header.svelte';
	import ConfirmDialog from '#lib/client/components/ConfirmDialog.svelte';
	import Toasts from '#lib/client/components/Toasts.svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { addBackstop, leaveBackstop, openSection } from '#lib/client/AppHistory.js';
	import { localUser } from '#lib/client/User.svelte.js';
	import {
		afterLogin,
		getUnlockedSession,
		hasUnsavedRecoveryKey,
		keepUnlockedSession
	} from '#lib/client/auth/Session.js';
	import { applyTheme, preferencesOf } from '#lib/client/settings/Preferences.js';
	import { syncEngine } from '#lib/client/sync/Sync.svelte.js';

	let { children } = $props();

	const PUBLIC_ROUTES: (string | null)[] = ['/login', '/register', '/recover'];

	$effect(() => {
		// Pages are a static shell, so access is decided here: only a user that has unlocked their
		// private key in this tab can see their notes. The API checks the server session itself.
		const session = getUnlockedSession();
		const routeId = page.route.id;

		// (Re-)initialize localUser as otherwise it will lose the user state when navigating to a new page.
		localUser.init(session?.userId);

		if (!session && !PUBLIC_ROUTES.includes(routeId)) {
			// An MCP client's sign-in comes back after logging in.
			const next = afterLogin(page.url.pathname + page.url.search);
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved, plus a query
			goto(resolve('/login') + (next ? `?next=${encodeURIComponent(next)}` : ''), {
				replace: true
			});
		} else if (session && hasUnsavedRecoveryKey()) {
			// A new recovery key from logging in, which the login page shows until the user saved it:
			// their old one no longer works.
			if (routeId !== '/login') goto(resolve('/login'), { replace: true });
		} else if (session && routeId === '/login') {
			const next = afterLogin(page.url.searchParams.get('next'));
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- checked by afterLogin
			goto(next ?? resolve('/(notes)'), { replace: true });
		}
	});

	// Links go through openSection(). While a page is still loading, SvelteKit doesn't call
	// beforeNavigate() for another link, but adds an entry for it right away. So links are handled
	// when they're clicked, except for those in the text of a note, as the editor decides on those.
	function onclickcapture(event: MouseEvent) {
		if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		const link = event.target instanceof Element && event.target.closest('a');
		if (!link || !link.href || link.target || link.hasAttribute('download')) return;
		if (link.origin !== location.origin) return;
		if (link.closest('[data-note-id]')) return;
		event.preventDefault();
		void openSection(new URL(link.href));
	}
	beforeNavigate((navigation) => {
		const to = navigation.to?.url;
		if (navigation.type !== 'link' || !navigation.from || !to) return;
		navigation.cancel();
		void openSection(to);
	});

	$effect(() => {
		if (page.state.backstop) leaveBackstop();
	});

	$effect(() => {
		const user = localUser.data;
		// Sync in the background for as long as the user is unlocked; logout() stops it.
		if (user && getUnlockedSession()?.userId === user.id) {
			syncEngine.start({ id: user.id, username: user.username });
		}
	});

	$effect(() => {
		const user = localUser.data;
		// Runs again on every page, so a remembered session lasts for a while after the app was last
		// used, rather than since logging in. Turning "Stay logged in" off forgets it right away.
		void page.route.id;
		const session = getUnlockedSession();
		if (user && session?.userId === user.id) {
			keepUnlockedSession(session, preferencesOf(user).stayLoggedIn);
		}
	});

	$effect(() => {
		const theme = localUser.data?.preferences?.theme;
		// Without a user, the theme remembered by app.html stays in place.
		if (theme) {
			applyTheme(theme);
		}
	});
</script>

<svelte:window {onclickcapture} ontouchendcapture={addBackstop} />

<Header />
{@render children()}
<Toasts />
<ConfirmDialog />
