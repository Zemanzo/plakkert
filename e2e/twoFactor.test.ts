import { createHmac } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
	expect,
	logIn,
	newNote,
	note,
	PASSWORD,
	settingsRow,
	test,
	uniqueName,
	url,
	waitSynced
} from './helpers';

/** Decodes base32 (RFC 4648), as authenticator apps take the key. */
function base32Decode(text: string) {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const character of text.replace(/[\s=]/g, '').toUpperCase()) {
		value = (value << 5) | alphabet.indexOf(character);
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Buffer.from(bytes);
}

/** The code an authenticator app shows for the key (RFC 6238: SHA-1, 6 digits, 30 seconds). */
function totp(key: string, time = Date.now()) {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
	const hmac = createHmac('sha1', base32Decode(key)).update(counter).digest();
	const offset = hmac[hmac.length - 1] & 0xf;
	const number = hmac.readUInt32BE(offset) & 0x7fffffff;
	return String(number % 1_000_000).padStart(6, '0');
}

/** A code that isn't the right one now. */
const wrongCode = (key: string) => (totp(key) === '000000' ? '111111' : '000000');

const twoFactorRow = (page: Page) => settingsRow(page, 'Two-factor authentication');

/** Sets up two-factor authentication in the settings, as the user would with their app. */
async function setUpTwoFactor(page: Page) {
	await page.goto(url('/settings'));
	await page.getByRole('button', { name: 'Set up', exact: true }).click();
	await page.getByLabel('Your password').fill(PASSWORD);
	await page.getByRole('button', { name: 'Continue' }).click();

	await expect(page.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
	const key = (await page.getByLabel('Key for your authenticator app').textContent())!.trim();
	await page.getByLabel('Then enter the code it shows').fill(totp(key));
	await page.getByRole('button', { name: 'Turn on', exact: true }).click();

	const backupCodes = await page.getByRole('list', { name: 'Backup codes' }).locator('li');
	await expect(backupCodes).toHaveCount(10);
	const codes = await backupCodes.allTextContents();
	await page.getByRole('button', { name: 'I’ve saved them' }).click();
	await expect(twoFactorRow(page).getByText('Enabled.', { exact: true })).toBeVisible();
	return { key, codes };
}

/** Logs in up to the point where the code is asked for. */
async function logInUntilCode(page: Page, username: string, password = PASSWORD) {
	await page.goto(url('/login'));
	await page.fill('#username', username);
	await page.fill('#password', password);
	await page.click('button[type=submit]');
	await expect(page.getByLabel('Code from your authenticator app')).toBeVisible();
}

test('with two-factor authentication, logging in needs a code from the app, or a backup code', async ({
	app
}) => {
	const username = uniqueName('twofactor');
	const a = await app.register(username);
	await a.context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const copied = () => a.page.evaluate(() => navigator.clipboard.readText());
	await newNote(a.page, 'Behind two factors');
	await waitSynced(a.page);

	let key = '';
	let codes: string[] = [];
	await test.step('setting it up needs the password, and a code from the app', async () => {
		await a.page.goto(url('/settings'));
		await a.page.getByRole('button', { name: 'Set up', exact: true }).click();
		await a.page.getByLabel('Your password').fill('not my password');
		await a.page.getByRole('button', { name: 'Continue' }).click();
		await expect(a.page.getByText('The password is wrong.')).toBeVisible();
		await a.page.getByLabel('Your password').fill(PASSWORD);
		await a.page.getByRole('button', { name: 'Continue' }).click();

		key = (await a.page.getByLabel('Key for your authenticator app').textContent())!.trim();
		expect(key.replace(/\s/g, '')).toMatch(/^[A-Z2-7]+=*$/);
		await a.page.getByRole('button', { name: 'Copy key' }).click();
		await expect(a.page.getByRole('button', { name: 'Copied' })).toBeVisible();
		expect(await copied()).toBe(key.replace(/\s/g, ''));
		await a.page.getByLabel('Then enter the code it shows').fill(wrongCode(key));
		await a.page.getByRole('button', { name: 'Turn on', exact: true }).click();
		await expect(a.page.getByText('That code isn’t right.')).toBeVisible();

		await a.page.getByLabel('Then enter the code it shows').fill(totp(key));
		await a.page.getByRole('button', { name: 'Turn on', exact: true }).click();
		const list = a.page.getByRole('list', { name: 'Backup codes' }).locator('li');
		await expect(list).toHaveCount(10);
		codes = await list.allTextContents();
		await a.page.getByRole('button', { name: 'Copy backup codes' }).click();
		await expect(a.page.getByRole('button', { name: 'Copied' })).toBeVisible();
		expect((await copied()).split(/\r?\n/)).toEqual(codes);
		await a.page.getByRole('button', { name: 'I’ve saved them' }).click();
		await expect(twoFactorRow(a.page).getByText('Enabled.', { exact: true })).toBeVisible();
	});

	await test.step('another device needs the code, and only the right one', async () => {
		const { page } = await app.open('new laptop');
		await logInUntilCode(page, username);
		await page.getByLabel('Code from your authenticator app').fill(wrongCode(key));
		await page.getByRole('button', { name: 'Log in' }).click();
		await expect(page.getByText('That code isn’t right.')).toBeVisible();

		await page.getByLabel('Code from your authenticator app').fill(totp(key));
		await page.getByRole('button', { name: 'Log in' }).click();
		await page.waitForURL(url('/'));
		await expect(note(page, 'Behind two factors')).toBeVisible();
	});

	await test.step('without the app, a backup code works, once', async () => {
		const { page } = await app.open('borrowed laptop');
		await logInUntilCode(page, username);
		await page.getByRole('button', { name: 'Lost your app? Use a backup code' }).click();
		await page.getByLabel('One of your backup codes').fill(codes[0]);
		await page.getByRole('button', { name: 'Log in' }).click();
		await page.waitForURL(url('/'));
		await expect(note(page, 'Behind two factors')).toBeVisible();

		const other = await app.open('another borrowed laptop');
		await logInUntilCode(other.page, username);
		await other.page.getByRole('button', { name: 'Lost your app? Use a backup code' }).click();
		await other.page.getByLabel('One of your backup codes').fill(codes[0]);
		await other.page.getByRole('button', { name: 'Log in' }).click();
		await expect(other.page.getByText('That backup code isn’t right.')).toBeVisible();
	});

	await test.step('a session alone can’t turn it off', async () => {
		const response = await a.page.evaluate(async () => {
			const response = await fetch('/api/auth/two-factor/disable', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ password: 'bm90IHRoZSBhdXRoIGtleQ==' })
			});
			return response.status;
		});
		expect(response).toBe(400);
		const { page } = await app.open('yet another device');
		await logInUntilCode(page, username);
	});
});

test('turning two-factor authentication off needs the password', async ({ app }) => {
	const username = uniqueName('twofactoroff');
	const { page } = await app.register(username);
	const { codes } = await setUpTwoFactor(page);

	await test.step('new backup codes replace the old ones', async () => {
		await twoFactorRow(page).getByRole('button', { name: 'Manage', exact: true }).click();
		await page.getByLabel('Your password').fill(PASSWORD);
		await page.getByRole('button', { name: 'New backup codes' }).click();
		const list = page.getByRole('list', { name: 'Backup codes' }).locator('li');
		await expect(list).toHaveCount(10);
		expect(await list.allTextContents()).not.toContain(codes[1]);
		await page.getByRole('button', { name: 'I’ve saved them' }).click();

		const other = await app.open('old backup code');
		await logInUntilCode(other.page, username);
		await other.page.getByRole('button', { name: 'Lost your app? Use a backup code' }).click();
		await other.page.getByLabel('One of your backup codes').fill(codes[1]);
		await other.page.getByRole('button', { name: 'Log in' }).click();
		await expect(other.page.getByText('That backup code isn’t right.')).toBeVisible();
	});

	await test.step('after turning it off, the password is enough again', async () => {
		await twoFactorRow(page).getByRole('button', { name: 'Manage', exact: true }).click();
		await page.getByLabel('Your password').fill(PASSWORD);
		await page.getByRole('button', { name: 'Turn off', exact: true }).click();
		await expect(page.getByRole('button', { name: 'Set up', exact: true })).toBeVisible();

		const other = await app.open('password only');
		await other.page.goto(url('/login'));
		await logIn(other.page, username);
	});
});

test('setting a new password with the recovery key still asks for the code', async ({ app }) => {
	const username = uniqueName('twofactorrecover');
	const { page, recoveryKey } = await app.register(username);
	const { key } = await setUpTwoFactor(page);

	const other = await app.open('forgot everything but the phone');
	await other.page.goto(url('/recover'));
	await other.page.fill('#username', username);
	await other.page.fill('#recoveryKey', recoveryKey);
	await other.page.fill('#password', 'my new password');
	await other.page.fill('#repeatedPassword', 'my new password');
	await other.page.getByRole('button', { name: 'Set new password' }).click();
	await other.page.getByRole('button', { name: 'I’ve saved it, log in' }).click();

	await other.page.getByLabel('Code from your authenticator app').fill(totp(key));
	await other.page.getByRole('button', { name: 'Log in' }).click();
	await other.page.waitForURL(url('/'));
});
