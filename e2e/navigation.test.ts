import type { BrowserContext, Page } from '@playwright/test';
import {
	closeNote,
	expect,
	logIn,
	newNote,
	note,
	openedNote,
	openNote,
	test,
	uniqueName,
	url,
	waitSynced
} from './helpers';

/** Opens the app in a new tab at a page, logging in if needed, as on a phone after a while. */
async function launch(context: BrowserContext, username: string, path: string) {
	const tab = await context.newPage();
	await tab.goto(url(path));
	const notesLink = tab.getByRole('link', { name: 'Notes' }).first();
	const password = tab.locator('#password');
	await expect(notesLink.or(password)).toBeVisible();
	if (await password.isVisible()) {
		await logIn(tab, username);
		await expect(notesLink).toBeVisible();
	}
	return tab;
}

/** Where the history goes when going back, until it leaves the app. */
async function backTrail(page: Page) {
	const trail: string[] = [];
	for (let i = 0; i < 5; i++) {
		await page.goBack();
		await page.waitForTimeout(300);
		if (page.url() === 'about:blank') break;
		const here = new URL(page.url());
		trail.push(here.pathname + here.search);
	}
	return trail;
}

test('going back shows all notes, and then leaves the app', async ({ app }) => {
	const username = uniqueName('back');
	const { context, page } = await app.register(username);
	await newNote(page, 'A note');
	const tab = await launch(context, username, '/');

	await tab.getByRole('link', { name: 'Settings' }).click();
	await expect(tab).toHaveURL(url('/settings'));
	await tab.getByRole('link', { name: 'Notes' }).first().click();
	await openNote(tab, 'A note');
	await closeNote(tab);
	await tab.getByRole('link', { name: 'Archive' }).click();
	await expect(tab).toHaveURL(url('/archive'));
	await tab.getByRole('link', { name: 'Trash' }).click();
	await expect(tab).toHaveURL(url('/trash'));

	expect(await backTrail(tab)).toEqual(['/']);
});

test('going back from an open note closes it', async ({ app }) => {
	const { page } = await app.register(uniqueName('backnote'));
	await newNote(page, 'A note');
	await page.getByRole('link', { name: 'Archive' }).click();
	await page.getByRole('link', { name: 'Notes' }).first().click();
	await openNote(page, 'A note');

	await page.goBack();
	await expect(page.locator('.isFocused')).toHaveCount(0);
	await expect(page).toHaveURL(url('/'));
});

test('a section the app was opened at is replaced by all notes', async ({ app }) => {
	const username = uniqueName('backdirect');
	const { context } = await app.register(username);
	const tab = await launch(context, username, '/settings');
	await tab.getByRole('link', { name: 'Notes' }).first().click();
	await expect(tab).toHaveURL(url('/'));

	expect(await backTrail(tab)).toEqual([]);
});

/** Clicks links or buttons right after each other, before the page has followed the first one. */
async function clickQuickly(page: Page, ...selectors: string[]) {
	await page.evaluate((selectors) => {
		for (const selector of selectors) document.querySelector<HTMLElement>(selector)!.click();
	}, selectors);
	await page.waitForTimeout(1000);
}

test('tapping links in quick succession doesn’t leave the app', async ({ app }) => {
	const username = uniqueName('backquick');
	const { context, page } = await app.register(username);
	await newNote(page, 'A note');
	const tab = await launch(context, username, '/');
	const allNotes = 'nav[aria-label=Notes] a[href="/"]';
	const archive = 'nav[aria-label=Notes] a[href="/archive"]';
	const trash = 'nav[aria-label=Notes] a[href="/trash"]';

	// Going back to all notes twice would show whatever was open before the app.
	await tab.getByRole('link', { name: 'Archive' }).click();
	await expect(tab).toHaveURL(url('/archive'));
	await clickQuickly(tab, allNotes, allNotes);
	await expect(tab).toHaveURL(url('/'));
	await expect(note(tab, 'A note')).toBeVisible();

	// As would closing the open note twice.
	await openNote(tab, 'A note');
	await clickQuickly(tab, archive, trash);
	await expect(tab).toHaveURL(url('/trash'));
	await clickQuickly(tab, allNotes);
	await expect(tab).toHaveURL(url('/'));

	// Links to different sections, of which the first is still loading.
	await tab.getByRole('link', { name: 'Archive' }).click();
	await expect(tab).toHaveURL(url('/archive'));
	await clickQuickly(tab, trash, allNotes);
	await expect(tab).toHaveURL(url('/'));

	// Only the last section stays in the history.
	await clickQuickly(tab, archive, trash, 'header a[href="/settings"]');
	await expect(tab).toHaveURL(url('/settings'));
	expect(await backTrail(tab)).toEqual(['/']);
});

test('opening another note right after closing one', async ({ app }) => {
	const username = uniqueName('backswitch');
	const { context, page } = await app.register(username);
	await newNote(page, 'First note');
	await newNote(page, 'Second note');
	const tab = await launch(context, username, '/');

	await openNote(tab, 'First note');
	await tab.evaluate(() => {
		document.querySelector<HTMLElement>('.isFocused button[aria-label="Back to notes"]')!.click();
		const notes = [...document.querySelectorAll<HTMLElement>('[data-note-id]')];
		notes.find((note) => note.textContent!.includes('Second'))!.click();
	});
	await tab.waitForTimeout(1000);
	await expect(openedNote(tab)).toContainText('Second note');

	await tab.goBack();
	await expect(openedNote(tab)).toHaveCount(0);
	await expect(tab).toHaveURL(url('/'));
	expect(await backTrail(tab)).toEqual([]);
});

test('an installed app in Firefox for Android stays open when going back', async ({ app }) => {
	const username = uniqueName('backfirefox');
	const { page: other } = await app.register(username);
	await newNote(other, 'A note');
	await waitSynced(other);

	// It would show a blank page: https://bugzilla.mozilla.org/show_bug.cgi?id=2079243
	const { page } = await app.open('Firefox', {
		userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0',
		hasTouch: true
	});
	await page.addInitScript(() => {
		const original = window.matchMedia.bind(window);
		window.matchMedia = (query) => original(query === '(display-mode: standalone)' ? 'all' : query);
	});
	await page.goto(url('/login'));
	await logIn(page, username);

	// The first touch opens the note, which stays open.
	await note(page, 'A note').tap();
	await page.locator('.isFocused .ProseMirror').waitFor();
	await page.waitForTimeout(500);
	await expect(openedNote(page)).toHaveCount(1);
	await page.goBack();
	await expect(openedNote(page)).toHaveCount(0);

	await page.getByRole('link', { name: 'Archive' }).tap();
	await expect(page).toHaveURL(url('/archive'));
	for (let i = 0; i < 3; i++) {
		await page.goBack();
		await page.waitForTimeout(500);
		await expect(page).toHaveURL(url('/'));
		await expect(note(page, 'A note')).toBeVisible();
	}

	// And everything still works from there.
	await openNote(page, 'A note');
	await page.goBack();
	await expect(openedNote(page)).toHaveCount(0);
});
