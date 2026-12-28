import { self } from '$app/service-worker';
import { version } from '$app/env';
import { assets, immutable, prerendered } from '$app/manifest';
import {
	isForeignReferrer,
	SHARE_ACTION,
	SHARE_PATH,
	TAKE_SHARED,
	type SharedContent,
	type TakeSharedMessage
} from '../lib/shareTarget';

const CACHE_NAME = `cache-${version}`;
// Manifest paths are relative to the base path; resolve them against the worker's scope.
const toPathname = ({ path }: { path: string }) => new URL(path, self.registration.scope).pathname;
const PAGES = prerendered.map(toPathname);
const SHARE_ACTION_PATHNAME = toPathname({ path: SHARE_ACTION });
const SHARE_PAGE = new URL(SHARE_PATH, self.registration.scope);
const ASSETS = [...immutable.map(toPathname), ...assets.map(toPathname), ...PAGES];

// 1. Install event: Cache the app shell (all pages are prerendered), build artifacts and static
// files, so the app works without a connection.
self.addEventListener('install', (event) => {
	event.waitUntil(
		caches
			.open(CACHE_NAME)
			.then((cache) => cache.addAll(ASSETS))
			// Use the new version on the next page load, rather than once every tab is closed.
			.then(() => self.skipWaiting())
	);
});

// 2. Activate event: Clean up old caches when a new version deploys
self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches.keys().then(async (keys) => {
			for (const key of keys) {
				if (key !== CACHE_NAME) await caches.delete(key);
			}
		})
	);
});

// 3. Sharing into the app: the browser posts what was shared as a form, which stops here, as the
// server mustn't see it. The page it redirects to asks for it, to encrypt it. Until then it's only
// kept in memory: not in the page's address, which ends up in the browser's history, nor on disk.
const shared = new Map<string, { content: SharedContent; taken: () => void }>();
/** How long the page gets to ask for what was shared. */
const SHARED_TIMEOUT_MS = 60_000;

/**
 * Keeps what was shared until the page takes it.
 *
 * @returns Its id, and a promise for when it's no longer kept, to keep the worker alive for.
 */
function keepShared(content: SharedContent) {
	const id = crypto.randomUUID();
	const done = new Promise<void>((resolve) => {
		shared.set(id, { content, taken: resolve });
		setTimeout(resolve, SHARED_TIMEOUT_MS);
	}).finally(() => shared.delete(id));
	return { id, done };
}

async function receiveShared(event: FetchEvent) {
	const { request } = event;
	const page = new URL(SHARE_PAGE);
	try {
		// Other sites can post forms here too, also from a frame.
		if (request.destination !== 'document' || isForeignReferrer(request.referrer, page.origin)) {
			return new Response('Only apps can share into Plakkert.', { status: 403 });
		}
		const form = await request.formData();
		const field = (name: string) => {
			const value = form.get(name);
			return typeof value === 'string' ? value : '';
		};
		const { id, done } = keepShared({
			title: field('title'),
			text: field('text'),
			url: field('url')
		});
		event.waitUntil(done);
		page.searchParams.set('id', id);
	} catch (error) {
		// The page tells that nothing arrived.
		console.warn('Could not read what was shared', error);
	}
	return Response.redirect(page.href, 303);
}

self.addEventListener('message', (event) => {
	const message = event.data as TakeSharedMessage | undefined;
	if (message?.type !== TAKE_SHARED) return;
	const kept = shared.get(message.id);
	event.ports[0]?.postMessage(kept?.content ?? null);
	kept?.taken();
});

// 4. Fetch event: Serve the app from the cache, fall back to the network
self.addEventListener('fetch', (event) => {
	const { request } = event;
	const url = new URL(request.url);

	if (
		request.method === 'POST' &&
		url.origin === self.location.origin &&
		url.pathname === SHARE_ACTION_PATHNAME
	) {
		// Whatever happens, this never goes on to the network.
		const response = receiveShared(event);
		event.waitUntil(response);
		event.respondWith(response);
		return;
	}
	if (request.method !== 'GET') return;

	// Data and auth requests always go to the network; the app handles being offline itself.
	if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

	event.respondWith(
		(async () => {
			const cache = await caches.open(CACHE_NAME);

			// Opening a file, such as /licenses.txt, isn't a page of the app.
			if (request.mode === 'navigate' && !/\.\w+$/.test(url.pathname)) {
				// Every page is the same client-rendered shell, so any cached page can render any route.
				const page = PAGES.includes(url.pathname) ? url.pathname : '/';
				const cachedPage = await cache.match(page);
				if (cachedPage) return cachedPage;
			} else {
				const cachedResponse = await cache.match(request);
				if (cachedResponse) return cachedResponse;
			}

			try {
				return await fetch(request);
			} catch {
				return Response.error();
			}
		})()
	);
});
