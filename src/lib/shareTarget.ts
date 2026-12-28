/**
 * Sharing text and links into the installed app, from another app. The browser posts them to the
 * `share_target` in `static/manifest.json`, which the service worker intercepts. This is what the
 * service worker, the page and the server have to agree on.
 */

/**
 * What's shared is posted here. Keep in sync with the manifest. It isn't the page's own path, as
 * SvelteKit refuses to have anything posted to a prerendered page.
 */
export const SHARE_ACTION = '/share/receive';
/** The page that then saves it. */
export const SHARE_PATH = '/share';

/** What another app shared. Which fields have something in them differs per app. */
export interface SharedContent {
	title: string;
	text: string;
	url: string;
}

export const TAKE_SHARED = 'take-shared';

/** Asks the service worker for what was shared, which it then forgets. */
export interface TakeSharedMessage {
	type: typeof TAKE_SHARED;
	id: string;
}

/**
 * Whether a request came from another website, going by its referrer. It's empty when an app shares
 * something, or that app's `android-app:` address, but also for a site that hides it.
 */
export function isForeignReferrer(referrer: string, origin: string) {
	return /^https?:/i.test(referrer) && new URL(referrer).origin !== origin;
}
