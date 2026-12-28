import type { Page } from '@playwright/test';
import {
	appendToNote,
	closeNote,
	expect,
	expectGone,
	newNote,
	note,
	openSharing,
	PASSWORD,
	settingsRow,
	share,
	signUp,
	syncNow,
	syncStatus,
	test,
	uniqueName,
	url,
	waitSynced
} from './helpers';

/** Opens the dialog to delete the account, and submits it with the password. */
async function submitDeletion(page: Page, password: string) {
	const dialog = page.getByRole('dialog');
	if (!(await dialog.isVisible())) {
		await settingsRow(page, 'Delete account').getByRole('button', { name: 'Delete' }).click();
	}
	await dialog.getByLabel('Your password', { exact: true }).fill(password);
	await dialog.getByRole('button', { name: 'Delete account' }).click();
}

/** Everything the app keeps on the device: IndexedDB's records per table, and storage's keys. */
function storedOnDevice(page: Page) {
	return page.evaluate(async () => {
		const records: Record<string, number> = {};
		for (const { name } of await indexedDB.databases()) {
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				const opening = indexedDB.open(name!);
				opening.onsuccess = () => resolve(opening.result);
				opening.onerror = () => reject(opening.error);
			});
			for (const table of database.objectStoreNames) {
				records[table] = await new Promise<number>((resolve, reject) => {
					const counting = database.transaction(table).objectStore(table).count();
					counting.onsuccess = () => resolve(counting.result);
					counting.onerror = () => reject(counting.error);
				});
			}
			database.close();
		}
		return { records, storage: [...Object.keys(localStorage), ...Object.keys(sessionStorage)] };
	});
}

test('deleting the account removes it from the server and this device', async ({ app }) => {
	const username = uniqueName('delete');
	const a = await app.register(username);
	await newNote(a.page, 'Gone with the account');
	await waitSynced(a.page);
	const b = await app.login(username);
	await expect(note(b.page, 'Gone with the account')).toBeVisible();
	const otherTab = await a.context.newPage();

	await test.step('not with the wrong password, nor with only a session', async () => {
		await a.page.goto(url('/settings'));
		// Remembered on the device, so another tab is unlocked too.
		await a.page.getByLabel('Stay logged in').check();
		await a.page.getByRole('button', { name: 'Save Changes' }).click();
		await expect(a.page.getByText('All changes saved.')).toBeVisible();
		await otherTab.goto(url('/'));
		await expect(note(otherTab, 'Gone with the account')).toBeVisible();

		await submitDeletion(a.page, 'not my password');
		await expect(a.page.getByText('The password is wrong.')).toBeVisible();
		const response = await a.page.request.post(url('/api/user/delete'), { data: {} });
		expect(response.status()).toBe(400);
		expect((await a.page.request.get(url('/api/user'))).status()).toBe(200);
	});

	await test.step('with the password, it’s gone, also from this device', async () => {
		expect((await storedOnDevice(a.page)).records).toMatchObject({ users: 1, notes: 1 });
		await submitDeletion(a.page, PASSWORD);
		await a.page.waitForURL(url('/login'));
		await expect(a.page.getByText('Your account was deleted.')).toBeVisible();
		await expect(a.page.locator('#username')).toHaveValue('');
		await otherTab.waitForURL(url('/login'));

		const { records, storage } = await storedOnDevice(a.page);
		expect(Object.keys(records)).toContain('noteKeys');
		expect(Object.values(records).every((count) => count === 0)).toBe(true);
		// Besides SvelteKit's own, for scroll positions, only the theme stays.
		expect(storage.filter((key) => key.startsWith('plakkert') && key !== 'plakkert_theme')).toEqual(
			[]
		);
		expect((await a.page.request.get(url('/api/user'))).status()).toBe(401);
	});

	await test.step('nobody can log in to it, and other devices no longer sync', async () => {
		await a.page.fill('#username', username);
		await a.page.fill('#password', PASSWORD);
		await a.page.click('button[type=submit]');
		await expect(a.page.getByText(/invalid/i)).toBeVisible();

		await syncStatus(b.page).click();
		await expect(syncStatus(b.page)).toHaveText(/log in again/);
	});

	await test.step('the username is free again, for an account without the old notes', async () => {
		await a.page.goto(url('/register'));
		await signUp(a.page, username);
		await a.page.getByRole('button', { name: 'I’ve saved it, continue' }).click();
		await a.page.waitForURL(url('/'));
		await waitSynced(a.page);
		await expectGone(a.page, 'Gone with the account');

		// The other device, still unlocked for the old account, doesn't get mixed up with it.
		await syncStatus(b.page).click();
		await expect(syncStatus(b.page)).toHaveText(/log in again/);
	});
});

test('notes shared by a deleted account go, and notes shared with it stay', async ({ app }) => {
	const alice = uniqueName('alice');
	const bob = uniqueName('bob');
	const a = await app.register(alice);
	const b = await app.register(bob);

	for (const [from, to, text] of [
		[a.page, bob, 'Read by both'],
		[a.page, bob, 'Edited by both'],
		[b.page, alice, 'Owned by bob']
	] as const) {
		await newNote(from, text);
		await openSharing(from, text);
		await share(from, to, 'edit');
		await expect(from.locator('#shareOptions li', { hasText: to })).toBeVisible();
		await closeNote(from);
	}
	await syncNow(b.page);
	await expect(note(b.page, 'Edited by both')).toBeVisible();
	await syncNow(a.page);
	await appendToNote(a.page, 'Owned by bob', ', with a line of alice');
	await syncNow(a.page);

	// An edit that only reaches the server once the note is gone mustn't bring it back.
	await b.context.setOffline(true);
	await appendToNote(b.page, 'Edited by both', ', too late');
	await expect(syncStatus(b.page)).toHaveText(/Offline · 1 unsynced change/);

	await a.page.goto(url('/settings'));
	await submitDeletion(a.page, PASSWORD);
	await a.page.waitForURL(url('/login'));

	await b.context.setOffline(false);
	await waitSynced(b.page);
	await syncNow(b.page);
	await expectGone(b.page, 'Read by both');
	await expectGone(b.page, 'Edited by both');
	await expect(note(b.page, 'Owned by bob, with a line of alice')).toBeVisible();
	const changes = await b.page.request.get(url('/api/notes/changes'));
	expect(((await changes.json()) as { ids: string[] }).ids).toHaveLength(1);

	await openSharing(b.page, 'Owned by bob');
	await expect(b.page.locator('#shareOptions')).toContainText('Not shared with anyone yet.');
});

test('the account is gone from this device even if the server’s answer gets lost', async ({
	app
}) => {
	const { page } = await app.register(uniqueName('lost'));
	await page.goto(url('/settings'));
	await page.route('**/api/user/delete', async (route) => {
		await route.fetch();
		await route.abort();
	});
	await submitDeletion(page, PASSWORD);
	await page.waitForURL(url('/login'));
	expect((await storedOnDevice(page)).records).toMatchObject({ users: 0 });
});
