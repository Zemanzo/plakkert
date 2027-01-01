import type { Page } from '@playwright/test';
import {
	addTag,
	appendToNote,
	clickNoteButton,
	closeNote,
	deleteForever,
	expect,
	expectGone,
	newNote,
	note,
	openedNote,
	openNote,
	openSharing,
	share,
	syncNow,
	syncStatus,
	test,
	uniqueName,
	waitSynced
} from './helpers';

test('notes sync between devices, also after being offline', async ({ app }) => {
	const username = uniqueName('sync');
	const a = await app.register(username);
	await newNote(a.page, 'From A');
	await syncNow(a.page);

	const b = await app.login(username);

	await test.step('a new device gets the notes', async () => {
		await expect(note(b.page, 'From A')).toBeVisible();
	});

	await test.step('edits reach the other device', async () => {
		await appendToNote(b.page, 'From A', ' edited on B');
		await syncNow(b.page);
		await syncNow(a.page);
		await expect(note(a.page, 'From A edited on B')).toBeVisible();
	});

	await test.step('notes created offline are sent once back online', async () => {
		await a.context.setOffline(true);
		await newNote(a.page, 'Offline note');
		await appendToNote(a.page, 'Offline note', ' plus more');
		await expect(syncStatus(a.page)).toHaveText(/Offline · 1 unsynced change/);
		await a.context.setOffline(false);
		// Coming back online syncs by itself.
		await waitSynced(a.page);
		await syncNow(b.page);
		await expect(note(b.page, 'Offline note plus more')).toBeVisible();
	});

	await test.step('a note created and deleted offline never reaches the server', async () => {
		await a.context.setOffline(true);
		await newNote(a.page, 'Short-lived');
		await deleteForever(a.page, 'Short-lived');
		await a.context.setOffline(false);
		await waitSynced(a.page);
		const serverNotes = await a.page.evaluate(async () => (await fetch('/api/notes')).json());
		expect(serverNotes).toHaveLength(2);
	});

	await test.step('deleting on one device deletes on the other', async () => {
		await deleteForever(b.page, 'Offline note');
		await syncNow(b.page);
		await syncNow(a.page);
		await expectGone(a.page, 'Offline note');
	});

	await test.step('changes made offline on both devices are merged', async () => {
		await a.context.setOffline(true);
		await b.context.setOffline(true);
		await appendToNote(a.page, 'From A', ' then A offline');
		await appendToNote(b.page, 'From A', ' then B offline');
		await a.context.setOffline(false);
		await waitSynced(a.page);
		await b.context.setOffline(false);
		await waitSynced(b.page);
		await syncNow(a.page);

		for (const { page } of [a, b]) {
			await expect(note(page, 'From A edited on B then A offline then B offline')).toBeVisible();
			await expect(page.locator('[data-note-id]')).toHaveCount(1);
		}
	});
});

test('an open note shows and keeps changes from another device', async ({ app }) => {
	const username = uniqueName('open');
	const a = await app.register(username);
	await newNote(a.page, 'Plan');
	await syncNow(a.page);
	const b = await app.login(username);
	await openNote(b.page, 'Plan');
	const editor = openedNote(b.page).locator('.ProseMirror');
	await editor.click();
	await b.page.keyboard.press('Control+Home');

	await appendToNote(a.page, 'Plan', ' from the phone');
	await syncNow(a.page);
	// The open note covers the sync button; coming back to the app syncs too.
	const sync = () => b.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	await sync();
	await expect(editor).toHaveText('Plan from the phone');

	// The caret is still where it was.
	await b.page.keyboard.type('Big ');
	// And while something was typed that isn't saved yet.
	await appendToNote(a.page, 'Plan from the phone', ' again');
	await syncNow(a.page);
	await sync();
	await b.page.keyboard.type('new ');
	await expect(editor).toHaveText('Big new Plan from the phone again');
	await closeNote(b.page);
	await syncNow(b.page);
	await syncNow(a.page);
	await expect(note(a.page, 'Big new Plan from the phone again')).toBeVisible();
	await expect(a.page.locator('[data-note-id]')).toHaveCount(1);
});

test('what clashes is kept in a copy, and a color doesn’t clash', async ({ app }) => {
	const username = uniqueName('clash');
	const a = await app.register(username);
	await newNote(a.page, 'Buy milk');
	await addTag(a.page, 'Buy milk', 'shop');
	await syncNow(a.page);
	const b = await app.login(username);
	await expect(note(b.page, 'Buy milk')).toBeVisible();

	const replaceLastWord = async (page: Page, text: string, word: string) => {
		await openNote(page, text);
		await openedNote(page).locator('.ProseMirror').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.press('Control+Shift+ArrowLeft');
		await page.keyboard.type(word);
		await closeNote(page);
	};
	await b.context.setOffline(true);
	await replaceLastWord(a.page, 'Buy milk', 'bread');
	await syncNow(a.page);
	await replaceLastWord(b.page, 'Buy milk', 'eggs');
	await b.context.setOffline(false);
	await expect(b.page.locator('.toast', { hasText: 'changed in two places' })).toBeVisible();
	await waitSynced(b.page);
	await syncNow(a.page);

	for (const { page } of [a, b]) {
		await expect(page.locator('[data-note-id]')).toHaveCount(2);
		// The last change stays in the note.
		await expect(note(page, 'Buy eggs')).not.toContainText('Conflict copy');
		await expect(note(page, 'Buy bread')).toContainText('Conflict copy');
		await expect(note(page, 'Buy bread')).toContainText('shop');
	}

	await b.context.setOffline(true);
	await appendToNote(a.page, 'Buy eggs', ' today');
	await syncNow(a.page);
	await openNote(b.page, 'Buy eggs');
	await clickNoteButton(b.page, 'Pick color');
	await b.page.locator('#colorSelector-purple').dispatchEvent('click');
	await closeNote(b.page);
	await b.context.setOffline(false);
	await waitSynced(b.page);
	await syncNow(a.page);
	for (const { page } of [a, b]) {
		await expect(note(page, 'Buy eggs today')).toHaveAttribute('style', /purple/);
		await expect(page.locator('[data-note-id]')).toHaveCount(2);
	}
});

test('a clash in a shared note doesn’t take out someone else’s text', async ({ app }) => {
	const friend = uniqueName('friend');
	const a = await app.register(uniqueName('owner'));
	const b = await app.register(friend);
	await newNote(a.page, 'Meet Monday');
	await syncNow(a.page);
	await openSharing(a.page, 'Meet Monday');
	await share(a.page, friend, 'edit');
	await expect(a.page.locator('#shareOptions li', { hasText: friend.toLowerCase() })).toBeVisible();
	await closeNote(a.page);
	await syncNow(b.page);

	const retype = async (page: Page, text: string) => {
		await openNote(page, 'Meet');
		await openedNote(page).locator('.ProseMirror').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.press('Control+Shift+ArrowLeft');
		await page.keyboard.type(text);
		await closeNote(page);
	};
	await a.context.setOffline(true);
	await retype(b.page, 'Tuesday');
	await syncNow(b.page);
	await retype(a.page, 'Friday');
	await a.context.setOffline(false);
	await expect(note(a.page, 'Meet Tuesday')).toBeVisible();
	await expect(note(a.page, 'Meet Friday')).toContainText('Conflict copy');
	await waitSynced(a.page);
	await syncNow(b.page);
	await expect(b.page.locator('[data-note-id]')).toHaveCount(1);
	await expect(note(b.page, 'Meet Tuesday')).toBeVisible();
});
