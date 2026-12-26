import { goto, pushState, replaceState } from '$app/navigation';
import { resolve } from '$app/paths';
import { navigating, page } from '$app/state';
import { tick } from 'svelte';
import { getUnlockedSession } from './auth/Session';

// Like an app, the history is at most two entries deep: all notes, and the section that is open,
// e.g. the settings, the archive or a tag. Going back from a section shows all notes, and going
// back from there leaves the app, however much was opened in between. An open note adds an
// entry of its own, which going back closes.
//
// Going back takes a moment, in which the page still shows the old entry. If something else changed
// the history meanwhile, e.g. because of a second tap, it could go back twice and leave the app, to
// whatever was open before it. So changes wait for each other here.

let queue: Promise<unknown> = Promise.resolve();

/** Runs a change to the history once those before it are done. */
function enqueue(change: () => Promise<void>) {
	queue = queue.then(change).catch((error) => console.error(error));
	return queue;
}

/** How long to wait for the browser to go back, and for the page to follow. */
const TIMEOUT_MS = 3000;

/**
 * Goes back one entry, and waits until the page shows it.
 *
 * @returns Whether the browser went back.
 */
async function goBack() {
	const wentBack = await new Promise<boolean>((resolve) => {
		const onPopState = () => {
			clearTimeout(timeout);
			resolve(true);
		};
		const timeout = setTimeout(() => {
			removeEventListener('popstate', onPopState);
			resolve(false);
		}, TIMEOUT_MS);
		addEventListener('popstate', onPopState, { once: true });
		history.back();
	});
	const deadline = Date.now() + TIMEOUT_MS;
	while ((navigating.to || page.url.href !== location.href) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	await tick();
	return wentBack;
}

const isMain = (url: { pathname: string; search: string }) =>
	url.pathname === resolve('/(notes)') && url.search === '';

let latestSection = 0;

/** Opens the section a link goes to. Of links tapped in quick succession, the last one counts. */
export function openSection(to: URL) {
	const section = ++latestSection;
	return enqueue(async () => {
		if (section !== latestSection) return;
		// Close the open note first, as if going back, so its entry doesn't stay behind.
		while (page.state.openNoteId) {
			if (!(await goBack())) break;
		}
		if (to.href === page.url.href) return;
		if (isMain(page.url)) {
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- a link's own URL
			await goto(to, { state: { fromMain: true } });
		} else if (isMain(to) && page.state.fromMain) {
			await goBack();
		} else {
			// The app may have been opened at a section, with no entry for all notes before it.
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- a link's own URL
			await goto(to, { replace: true, state: { fromMain: page.state.fromMain } });
		}
	});
}

let removingNoteEntry = false;

/** Whether an open note's entry is being removed because the note was closed. */
export const isRemovingNoteEntry = () => removingNoteEntry;

/**
 * Adds, changes or removes the history entry of the open note, to match the note that is open.
 *
 * @param getOpenNoteId Called once it's this change's turn, as another note may be open by then.
 */
export function updateNoteEntry(getOpenNoteId: () => string | null) {
	return enqueue(async () => {
		const id = getOpenNoteId();
		const { openNoteId } = page.state;
		if (id === (openNoteId ?? null)) return;
		if (id === null) {
			removingNoteEntry = true;
			try {
				await goBack();
			} finally {
				removingNoteEntry = false;
			}
		} else if (openNoteId) {
			replaceState('', { ...page.state, openNoteId: id });
		} else {
			pushState('', { openNoteId: id });
		}
	});
}

// Going back from the first entry of an installed app should close it. Firefox for Android has a bug
// in which it shows a blank page instead, even when it's opened again, without telling the page:
// https://bugzilla.mozilla.org/show_bug.cgi?id=2079243
// So there, all notes get another entry below them. Going back to that returns to all notes. It
// can't close the app, as Firefox doesn't let a page do that.

/** The first version of Firefox for Android in which it's fixed. */
const FIREFOX_FIXED_IN = 164;

const goesBlankOnLeaving = () => {
	const version = /Android.*Firefox\/(\d+)/.exec(navigator.userAgent)?.[1];
	return (
		version !== undefined &&
		Number(version) < FIREFOX_FIXED_IN &&
		matchMedia('(display-mode: standalone)').matches
	);
};

/**
 * Adds the entry below all notes, where that's needed. To be called when the user touched the page,
 * as Firefox skips entries of pages that weren't.
 */
export function addBackstop() {
	if (!goesBlankOnLeaving()) return;
	void enqueue(async () => {
		// Firefox only knows about the touch once its event has been handled.
		await new Promise((resolve) => setTimeout(resolve));
		const { backstop, aboveBackstop, openNoteId } = page.state;
		if (backstop || aboveBackstop || openNoteId) return;
		if (!isMain(page.url) || !getUnlockedSession()) return;
		replaceState('', { backstop: true });
		pushState('', { aboveBackstop: true });
	});
}

/** Returns to all notes, after going back to the entry below them. */
export function leaveBackstop() {
	void enqueue(async () => {
		if (page.state.backstop && getUnlockedSession()) pushState('', { aboveBackstop: true });
	});
}
