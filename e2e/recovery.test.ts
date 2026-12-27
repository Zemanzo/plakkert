import type { Page } from '@playwright/test';
import {
	expect,
	logIn,
	newNote,
	note,
	PASSWORD,
	settingsRow,
	shownRecoveryKey,
	signUp,
	syncStatus,
	test,
	uniqueName,
	url,
	waitSynced
} from './helpers';

const NEW_PASSWORD = 'a password I will remember this time';
/** Has the form of a recovery key, but isn't anyone's. */
const SOMEONE_ELSES_KEY = '0000-1111-2222-3333-4444-5555-6666-7777';

/** Fills in and submits the form to set a new password with the recovery key. */
async function submitRecovery(page: Page, username: string, recoveryKey: string) {
	await page.fill('#username', username);
	await page.fill('#recoveryKey', recoveryKey);
	await page.fill('#password', NEW_PASSWORD);
	await page.fill('#repeatedPassword', NEW_PASSWORD);
	await page.getByRole('button', { name: 'Set new password' }).click();
}

test('a forgotten password can be replaced with the recovery key, keeping the notes', async ({
	app
}) => {
	const username = uniqueName('forgot');
	const a = await app.register(username);
	// 256 bits: 52 letters and digits, in groups of 4.
	expect(a.recoveryKey).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){12}$/);
	await newNote(a.page, 'Written before I forgot');
	await waitSynced(a.page);

	const { page } = await app.open('new phone');
	await page.goto(url('/login'));
	await page.getByRole('link', { name: 'Forgot your password?' }).click();
	await page.waitForURL(url('/recover'));

	await test.step('only with the account’s own recovery key', async () => {
		await submitRecovery(page, username, 'my old password');
		await expect(page.getByText('That isn’t a recovery key.')).toBeVisible();

		await submitRecovery(page, username, SOMEONE_ELSES_KEY);
		await expect(page.getByText('That isn’t the recovery key of this account.')).toBeVisible();
	});

	let newRecoveryKey: string | null = null;
	await test.step('typed however, it sets the password, and gives a new key', async () => {
		await submitRecovery(page, username, a.recoveryKey.toLowerCase().replace(/-/g, ' '));
		await expect(page.getByText('Your new password is set')).toBeVisible();
		newRecoveryKey = await shownRecoveryKey(page).textContent();
		expect(newRecoveryKey).not.toBe(a.recoveryKey);

		await page.getByRole('button', { name: 'I’ve saved it, log in' }).click();
		await page.waitForURL(url('/'));
		await expect(note(page, 'Written before I forgot')).toBeVisible();
	});

	await test.step('the other device has to log in again', async () => {
		await syncStatus(a.page).click();
		await expect(syncStatus(a.page)).toHaveText(/log in again/);
	});

	await test.step('the old password and the old recovery key no longer work', async () => {
		const other = await app.open('old laptop');
		await other.page.goto(url('/login'));
		await other.page.fill('#username', username);
		await other.page.fill('#password', PASSWORD);
		await other.page.click('button[type=submit]');
		await expect(other.page.getByText(/invalid/i)).toBeVisible();

		await other.page.goto(url('/recover'));
		await submitRecovery(other.page, username, a.recoveryKey);
		await expect(
			other.page.getByText('That isn’t the recovery key of this account.')
		).toBeVisible();

		await other.page.goto(url('/login'));
		await logIn(other.page, username, NEW_PASSWORD);
		await expect(note(other.page, 'Written before I forgot')).toBeVisible();
	});

	await test.step('the new recovery key works, once', async () => {
		const another = await app.open('yet another device');
		await another.page.goto(url('/recover'));
		await submitRecovery(another.page, username, newRecoveryKey!);
		await expect(another.page.getByText('Your new password is set')).toBeVisible();
	});
});

test('a new recovery key from the settings needs the password, and replaces the old one', async ({
	app
}) => {
	const username = uniqueName('replace');
	const { page, recoveryKey: oldKey } = await app.register(username);
	await page.goto(url('/settings'));
	const row = settingsRow(page, 'Recovery key');
	await expect(row.getByText(/^Created on/)).toBeVisible();
	await row.getByRole('button', { name: 'Manage', exact: true }).click();

	await page.getByLabel('Your password').fill('not my password');
	await page.getByRole('button', { name: 'Make a recovery key' }).click();
	await expect(page.getByText('The password is wrong.')).toBeVisible();

	await page.getByLabel('Your password').fill(PASSWORD);
	await page.getByRole('button', { name: 'Make a recovery key' }).click();
	const newKey = (await shownRecoveryKey(page).textContent())!;
	expect(newKey).not.toBe(oldKey);
	await page.getByRole('button', { name: 'I’ve saved it', exact: true }).click();
	await expect(shownRecoveryKey(page)).toBeHidden();

	const other = await app.open('forgetful device');
	await other.page.goto(url('/recover'));
	await submitRecovery(other.page, username, oldKey);
	await expect(other.page.getByText('That isn’t the recovery key of this account.')).toBeVisible();
	await submitRecovery(other.page, username, newKey);
	await expect(other.page.getByText('Your new password is set')).toBeVisible();
	await other.page.getByRole('button', { name: 'I’ve saved it, log in' }).click();
	await other.page.waitForURL(url('/'));
});

test('a recovery key can be copied, and its lines are about as long as each other', async ({
	app
}) => {
	const { context, page } = await app.open('new user');
	await page.goto(url('/register'));
	await signUp(page, uniqueName('copy'));
	const key = shownRecoveryKey(page);
	await expect(key).toBeVisible();

	/** How many groups of 4 are on each line. */
	const lines = () =>
		key.evaluate((output) => {
			const groups = new Map<number, number>();
			for (const part of output.querySelectorAll('span')) {
				const top = Math.round(part.getBoundingClientRect().top);
				groups.set(top, (groups.get(top) ?? 0) + part.textContent.match(/\w{4}/g)!.length);
			}
			return [...groups.values()];
		});
	for (const [width, expected] of [
		[1280, [13]],
		[500, [7, 6]],
		[360, [5, 4, 4]],
		[320, [5, 4, 4]]
	] as const) {
		await page.setViewportSize({ width, height: 800 });
		await expect.poll(lines, `${width}px wide`).toEqual(expected);
	}

	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.getByRole('button', { name: 'Copy recovery key' }).click();
	await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await key.textContent());
});

test('a session alone can’t set up a recovery key', async ({ app }) => {
	const { page } = await app.register(uniqueName('session'));
	const sealed = {
		recoveryAuthKey: 'YW4gYXR0YWNrZXIncyByZWNvdmVyeSBhdXRoIGtleQ==',
		privateKey: 'c29tZSBvdGhlciBwcml2YXRlIGtleQ==',
		nonce: 'bm9uY2Vub25jZW5v'
	};
	const put = (body: unknown) =>
		page.evaluate(async (body) => {
			const response = await fetch('/api/user/recovery', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			});
			return { status: response.status, body: await response.json().catch(() => null) };
		}, body);

	expect((await put(sealed)).status).toBe(400);
	const publicKey = await page.evaluate(
		async () => ((await (await fetch('/api/user')).json()) as { publicKey: string }).publicKey
	);
	const wrong = await put({ ...sealed, publicKey, currentAuthKey: 'bm90IHRoZSBhdXRoIGtleQ==' });
	expect(wrong.status).toBe(403);
	expect(wrong.body.code).toBe('INVALID_PASSWORD');
});
