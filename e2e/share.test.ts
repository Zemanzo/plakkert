import type { BrowserContext, Page } from '@playwright/test';
import { expect, logIn, newNote, note, test, uniqueName, url, waitSynced } from './helpers';

/** Posts what's shared like the browser does for the manifest's share target. */
async function shareInto(page: Page, fields: Record<string, string>) {
	await page.evaluate((fields) => {
		const form = document.createElement('form');
		form.method = 'POST';
		form.action = '/share/receive';
		form.enctype = 'multipart/form-data';
		for (const [name, value] of Object.entries(fields)) {
			const input = document.createElement('textarea');
			input.name = name;
			input.value = value;
			form.append(input);
		}
		document.body.append(form);
		form.submit();
	}, fields);
}

/** Everything that's sent to the server, by pages and the service worker. */
function recordRequests(context: BrowserContext) {
	const sent: string[] = [];
	// Routing sees only what goes on to the network, not what the service worker answers.
	void context.route('**/*', async (route) => {
		const request = route.request();
		sent.push(`${request.method()} ${request.url()} ${request.postData() ?? ''}`);
		await route.continue();
	});
	return sent;
}

test('sharing into the app makes a note, without the server seeing its text', async ({ app }) => {
	const { context, page } = await app.register(uniqueName('Share'));
	await page.evaluate(() => navigator.serviceWorker.ready);
	const sent = recordRequests(context);

	await shareInto(page, { title: 'Shared page', text: 'https://example.com/article' });
	await page.waitForURL(url('/'));
	await expect(page.getByText('Saved as a new note.')).toBeVisible();
	const shared = note(page, 'Shared page');
	await expect(shared).toHaveCount(1);
	await expect(shared.locator('a[href="https://example.com/article"]')).toHaveCount(1);

	await expect.poll(() => sent.some((line) => line.includes('/api/notes'))).toBe(true);
	await waitSynced(page);
	expect(sent.filter((line) => /Shared page|example\.com|\/share\b/.test(line))).toEqual([]);

	await page.reload();
	await expect(shared).toHaveCount(1);
});

test('sharing works offline and while locked, and syncs after logging in', async ({ app }) => {
	const username = uniqueName('ShareLocked');
	const { context, page } = await app.register(username);
	await newNote(page, 'Already here');
	await page.evaluate(() => navigator.serviceWorker.ready);
	await page.getByRole('button', { name: 'Sign out' }).click();
	await page.waitForURL(url('/login'));

	await context.setOffline(true);
	await shareInto(page, { text: 'Shared while locked' });
	await expect(
		page.getByText(/Saved as a new note for sharelocked.*Log in to see it/)
	).toBeVisible();
	await page.waitForURL(url('/login'));

	await logIn(page, username);
	await expect(note(page, 'Shared while locked')).toHaveCount(1);
	await context.setOffline(false);
	await page.reload();
	await waitSynced(page);

	const other = await app.login(username);
	await expect(note(other.page, 'Shared while locked')).toHaveCount(1);
});

test('sharing asks to log in first on a device without an account', async ({ app }) => {
	const { page } = await app.open('new device');
	await page.goto(url('/login'));
	await page.evaluate(() => navigator.serviceWorker.ready);
	await shareInto(page, { text: 'Too early' });
	await expect(page.getByRole('alert')).toHaveText(/Log in on this device first/);

	// What was shared is gone after a reload, and says so.
	await page.reload();
	await expect(page.getByRole('alert')).toHaveText(/share it again/);
});

test('another site can’t post a note into the app', async ({ app }) => {
	const { page } = await app.register(uniqueName('ShareForeign'));
	await page.evaluate(() => navigator.serviceWorker.ready);
	// The same server at another address is another site.
	const foreign = url('/robots.txt').replace('localhost', '127.0.0.1');
	await page.goto(foreign);
	await page.evaluate((action) => {
		const form = document.createElement('form');
		form.method = 'POST';
		form.action = action;
		const input = document.createElement('input');
		input.name = 'text';
		input.value = 'Unwanted';
		form.append(input);
		document.documentElement.append(form);
		form.submit();
	}, url('/share/receive'));
	await expect(page.getByText('Only apps can share into Plakkert.')).toBeVisible();
	await page.goto(url('/'));
	await expect(page.getByRole('button', { name: /new note/i })).toBeVisible();
	await expect(note(page, 'Unwanted')).toHaveCount(0);
});

test('without the service worker, the server doesn’t take what’s shared', async ({ request }) => {
	const response = await request.post(url('/share/receive'), {
		multipart: { text: 'Not for the server' },
		headers: { origin: 'null' },
		maxRedirects: 0
	});
	expect(response.status()).toBe(303);
	expect(response.headers().location).toBe('/share');
});
