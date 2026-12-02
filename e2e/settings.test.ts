import type { BrowserContext, Page } from '@playwright/test';
import {
	closeNote,
	DAY_MS,
	expect,
	logIn,
	newNote,
	note,
	openNote,
	openedNote,
	settingsRow,
	syncNow,
	test,
	uniqueName,
	url
} from './helpers';

/** Changes a setting, by its label, and saves it. */
async function changeSetting(page: Page, label: string, checked: boolean) {
	await page.goto(url('/settings'));
	await page.getByLabel(label).setChecked(checked);
	await page.getByRole('button', { name: 'Save Changes' }).click();
	await expect(page.getByText('All changes saved.')).toBeVisible();
}

/** Opens the app in a new tab, as if it was opened again after closing it. */
async function reopen(context: BrowserContext) {
	const tab = await context.newPage();
	await tab.goto(url('/'));
	await expect(
		tab.getByRole('button', { name: /new note/i }).or(tab.locator('#password'))
	).toBeVisible();
	return tab;
}

const remembered = (page: Page) =>
	page.evaluate(() => {
		const stored = localStorage.getItem('plakkert_rememberedSession');
		return stored ? (JSON.parse(stored) as { expiresAt: number }) : null;
	});

test('"Stay logged in" keeps the notes unlocked after closing the app', async ({ app }) => {
	const username = uniqueName('stay');
	const { context, page } = await app.register(username);
	await newNote(page, 'Still here');

	await test.step('by default, the app is locked again once closed', async () => {
		const tab = await reopen(context);
		await expect(tab).toHaveURL(url('/login'));
		await tab.close();
	});

	await test.step('with the setting, it stays unlocked', async () => {
		await changeSetting(page, 'Stay logged in', true);
		const tab = await reopen(context);
		await expect(tab).toHaveURL(url('/'));
		await expect(tab.getByText('Still here')).toBeVisible();
		await tab.close();
	});

	await test.step('using the app makes it last longer', async () => {
		await page.evaluate(() => {
			const key = 'plakkert_rememberedSession';
			const session = JSON.parse(localStorage.getItem(key)!);
			localStorage.setItem(key, JSON.stringify({ ...session, expiresAt: Date.now() + 60_000 }));
		});
		const tab = await reopen(context);
		await expect(tab).toHaveURL(url('/'));
		expect((await remembered(tab))!.expiresAt).toBeGreaterThan(Date.now() + 29 * DAY_MS);
		await tab.close();
	});

	await test.step('until it expires', async () => {
		await page.evaluate(() => {
			const key = 'plakkert_rememberedSession';
			const session = JSON.parse(localStorage.getItem(key)!);
			localStorage.setItem(key, JSON.stringify({ ...session, expiresAt: Date.now() - 1 }));
		});
		const tab = await reopen(context);
		await expect(tab).toHaveURL(url('/login'));
		expect(await remembered(tab)).toBeNull();
		await tab.close();
	});

	await test.step('signing out forgets it', async () => {
		// Using the app remembers it again, once the user has loaded.
		await page.goto(url('/'));
		await expect.poll(() => remembered(page)).not.toBeNull();
		await page.getByRole('button', { name: 'Sign out' }).click();
		await page.waitForURL(url('/login'));
		expect(await remembered(page)).toBeNull();
	});

	await test.step('turning the setting off forgets it too', async () => {
		await logIn(page, username);
		await expect.poll(() => remembered(page)).not.toBeNull();
		await changeSetting(page, 'Stay logged in', false);
		await expect.poll(() => remembered(page)).toBeNull();
		// This tab stays unlocked until it's closed.
		await page.goto(url('/'));
		await expect(page.getByText('Still here')).toBeVisible();
		const tab = await reopen(context);
		await expect(tab).toHaveURL(url('/login'));
	});
});

test('long notes are taller, unless that is turned off on the device', async ({ app }) => {
	const username = uniqueName('tall');
	const { page } = await app.register(username);
	await newNote(page, 'Short');
	await newNote(page, `Long${'\nmore'.repeat(12)}`);
	await syncNow(page);
	const height = async (on: Page, text: string) =>
		Math.round((await note(on, text).boundingBox())!.height);

	await test.step('by default, they are', async () => {
		await expect.poll(() => height(page, 'Long')).toBe(508);
		expect(await height(page, 'Short')).toBe(250);
	});

	await test.step('turned off, they are like any other note, also after reloading', async () => {
		await changeSetting(page, 'Taller long notes', false);
		await page.goto(url('/'));
		await expect.poll(() => height(page, 'Long')).toBe(250);
		await page.reload();
		await expect.poll(() => height(page, 'Long')).toBe(250);
		expect(await height(page, 'Short')).toBe(250);
		await syncNow(page);
	});

	await test.step('but not on another device', async () => {
		const other = await app.login(username);
		await syncNow(other.page);
		await expect.poll(() => height(other.page, 'Long')).toBe(508);
		await other.page.goto(url('/settings'));
		await expect(other.page.getByLabel('Taller long notes')).toBeChecked();
	});

	await test.step('and it can be turned on again', async () => {
		await changeSetting(page, 'Taller long notes', true);
		await page.goto(url('/'));
		await expect.poll(() => height(page, 'Long')).toBe(508);
	});
});

test('on a narrow screen, notes can be shown two side by side', async ({ app }) => {
	const { page } = await app.register(uniqueName('columns'), {
		viewport: { width: 390, height: 760 }
	});
	await newNote(page, 'Left');
	await newNote(page, 'Right');
	const notes = page.locator('[data-note-id]');
	const boxes = async () => {
		const [first, second] = await Promise.all(
			[notes.nth(0), notes.nth(1)].map((n) => n.boundingBox())
		);
		return { first: first!, second: second! };
	};

	await test.step('by default, they are below each other', async () => {
		const { first, second } = await boxes();
		expect(second.y).toBeGreaterThan(first.y + first.height - 1);
	});

	await test.step('with the setting, next to each other', async () => {
		await changeSetting(page, 'Two notes side by side', true);
		await page.goto(url('/'));
		const { first, second } = await boxes();
		expect(Math.round(second.y)).toBe(Math.round(first.y));
		expect(second.x).toBeGreaterThan(first.x + first.width - 1);
		expect(second.x + second.width).toBeLessThanOrEqual(390);
	});

	await test.step('an open note still fills the screen', async () => {
		await openNote(page, 'Left');
		await expect
			.poll(async () => {
				const box = await openedNote(page).boundingBox();
				return box && [box.x, box.y, box.width, box.height].map(Math.round);
			})
			.toEqual([0, 0, 390, 760]);
	});
});

test('checked items can move to the bottom of their checklist', async ({ app }) => {
	const username = uniqueName('checked');
	const { page } = await app.register(username);
	await newNote(page, 'Groceries\n[ ] Milk\nBread\nEggs');
	const items = openedNote(page).locator('ul[data-type="taskList"] > li');
	const check = (text: string) => items.filter({ hasText: text }).locator('input').click();

	await test.step('by default, they stay where they are', async () => {
		await openNote(page, 'Groceries');
		await check('Milk');
		await expect(items).toHaveText([/Milk/, /Bread/, /Eggs/]);
		await check('Milk');
		await closeNote(page);
	});

	await test.step('with the setting, they move down, and back when unchecked', async () => {
		await changeSetting(page, 'Move checked items down', true);
		await page.goto(url('/'));
		await openNote(page, 'Groceries');
		await check('Milk');
		await expect(items).toHaveText([/Bread/, /Eggs/, /Milk/]);
		await check('Bread');
		await expect(items).toHaveText([/Eggs/, /Milk/, /Bread/]);
		await check('Bread');
		await expect(items).toHaveText([/Bread/, /Eggs/, /Milk/]);
		await closeNote(page);
	});

	await test.step('and the note is saved that way', async () => {
		await page.reload();
		await openNote(page, 'Groceries');
		await expect(items).toHaveText([/Bread/, /Eggs/, /Milk/]);
		await expect(items.filter({ hasText: 'Milk' }).locator('input')).toBeChecked();
		await closeNote(page);
		await syncNow(page);
	});

	await test.step('another device knows where they were too', async () => {
		const other = await app.login(username);
		await syncNow(other.page);
		// Settings like this one aren't synced.
		await changeSetting(other.page, 'Move checked items down', true);
		await other.page.goto(url('/'));
		await openNote(other.page, 'Groceries');
		const otherItems = openedNote(other.page).locator('ul[data-type="taskList"] > li');
		await expect(otherItems).toHaveText([/Bread/, /Eggs/, /Milk/]);
		await otherItems.filter({ hasText: 'Milk' }).locator('input').click();
		await expect(otherItems).toHaveText([/Milk/, /Bread/, /Eggs/]);
	});
});

test('the save button shows up without moving the settings', async ({ app }) => {
	const username = uniqueName('saving');
	const { page } = await app.register(username);

	for (const size of [
		{ width: 600, height: 700 },
		{ width: 1920, height: 900 }
	]) {
		await page.setViewportSize(size);
		await page.goto(url('/settings'));
		await expect(page.getByText(`Logged in as ${username.toLowerCase()}`)).toBeVisible();
		const heading = page.getByRole('heading', { name: 'Preferences', exact: true });
		const before = await heading.boundingBox();

		await page.getByLabel('Theme').selectOption('dark');
		await expect(page.getByRole('button', { name: 'Save Changes' })).toBeVisible();
		expect(await heading.boundingBox(), `at ${size.width}×${size.height}`).toEqual(before);

		await page.getByRole('button', { name: 'Save Changes' }).click();
		await expect(page.getByText('All changes saved.')).toBeVisible();
		expect(await heading.boundingBox()).toEqual(before);
		// Back to the default, and saved before the next round reloads the page: otherwise the theme
		// is still dark then, and choosing dark again changes nothing.
		await page.getByLabel('Theme').selectOption('system');
		await page.getByRole('button', { name: 'Save Changes' }).click();
		await expect(page.getByText('All changes saved.')).toBeVisible();
	}
});

test('the settings fill one column after the other, in the columns there’s room for', async ({
	app
}) => {
	const { page } = await app.register(uniqueName('columns'));
	const scroller = page.locator('main section');
	const shot = async (name: string) => {
		if (process.env.SHOT_DIR) {
			await page.screenshot({ path: `${process.env.SHOT_DIR}/settings-${name}.png` });
		}
	};
	const scrolls = (selector: string) =>
		page.locator(selector).evaluate((el) => el.scrollHeight > el.clientHeight);

	/** The sections in each column, after checking their order, and that none is off screen. */
	async function columns() {
		expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
		const sections = await page
			.locator('.sections > .preferencesList:not([hidden])')
			.evaluateAll((elements) =>
				elements.map((element) => {
					const { x, y, bottom, height } = element.getBoundingClientRect();
					return { name: element.querySelector('h2')!.textContent, x, y, bottom, height };
				})
			);
		expect(sections.at(-1)?.name).toBe('MCP');
		const result: (typeof sections)[] = [];
		for (const section of sections) {
			const column = result.at(-1);
			if (column && Math.abs(column[0].x - section.x) < 1) {
				expect(section.y, `${section.name} is lower`).toBeGreaterThan(column.at(-1)!.bottom);
				column.push(section);
			} else {
				if (column) expect(section.x, `${section.name} is further`).toBeGreaterThan(column[0].x);
				result.push([section]);
			}
		}
		return result;
	}

	await test.step('wide: a column is filled first, also with room for more columns', async () => {
		await page.setViewportSize({ width: 2560, height: 1200 });
		await page.goto(url('/settings'));
		await expect(settingsRow(page, 'Recovery key').getByText(/^Created on/)).toBeVisible();
		await expect(page.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible();
		await shot('wide');
		const all = await columns();
		expect(all.length, 'the other columns there’s room for are empty').toBe(2);

		// What the second column starts with doesn't fit at the bottom of the first.
		const [first, second] = all;
		const footer = (await page.locator('main footer').boundingBox())!;
		const gap = first[1].y - first[0].bottom;
		expect(first.at(-1)!.bottom + gap + second[0].height).toBeGreaterThan(footer.y);

		expect(await scrolls('main section'), 'the settings scroll').toBe(false);
		// The links to the source code and licenses are at the bottom, not right below the settings.
		const screen = (await scroller.boundingBox())!;
		expect(footer.y + footer.height).toBeCloseTo(screen.y + screen.height, 0);
	});

	await test.step('lower: more columns are used, and the settings scroll once all are', async () => {
		await page.setViewportSize({ width: 2560, height: 750 });
		await expect.poll(async () => (await columns()).length).toBeGreaterThan(2);
		await page.setViewportSize({ width: 1920, height: 500 });
		await expect.poll(async () => (await columns()).length).toBe(3);
		expect(await scrolls('main section'), 'the settings scroll').toBe(true);
		expect(await scrolls('html'), 'the page scrolls').toBe(false);
	});

	await test.step('narrow: one column, and only the settings scroll, not the page', async () => {
		await page.setViewportSize({ width: 600, height: 900 });
		await expect.poll(async () => (await columns()).length).toBe(1);
		await shot('narrow');
		expect(await scrolls('main section'), 'the settings scroll').toBe(true);
		expect(await scrolls('html'), 'the page scrolls').toBe(false);
	});
});

test('using the settings doesn’t change their size, so nothing moves to another column', async ({
	app
}) => {
	const { page } = await app.register(uniqueName('still'));
	const sections = page.locator('.sections > .preferencesList');
	/** Where every section is, and how big. */
	const boxes = () =>
		sections.evaluateAll((elements) =>
			elements.map((element) => {
				const { x, y, width, height } = element.getBoundingClientRect();
				return [x, y, width, height].map(Math.round);
			})
		);
	const dialog = page.getByRole('dialog');
	/** Opens a dialog with a button in the settings, checks it's right next to it, and closes it. */
	async function checkDialog(row: string, buttonName: string) {
		const button = settingsRow(page, row).getByRole('button', { name: buttonName, exact: true });
		await button.click();
		await expect(dialog).toBeVisible();
		const opener = (await button.boundingBox())!;
		const box = (await dialog.boundingBox())!;
		const gap = Math.min(
			Math.abs(box.y - (opener.y + opener.height)),
			Math.abs(opener.y - (box.y + box.height))
		);
		expect(gap, `${row}: right below or above its button`).toBeLessThan(16);
		expect(box.x + box.width, `${row}: lined up with its button`).toBeCloseTo(
			opener.x + opener.width,
			-1
		);
		expect(await boxes(), `${row}: nothing else changed`).toEqual(before);
		await page.keyboard.press('Escape');
		await expect(dialog).toHaveCount(0);
	}

	await page.setViewportSize({ width: 1920, height: 1000 });
	await page.goto(url('/settings'));
	// What the sections load by themselves.
	await expect(settingsRow(page, 'Recovery key').getByText(/^Created on/)).toBeVisible();
	await expect(page.getByRole('button', { name: 'Set up', exact: true })).toBeVisible();
	await expect(page.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible();
	const before = await boxes();
	expect(before.length).toBeGreaterThan(1);

	await test.step('exporting with or without a password', async () => {
		await page.getByLabel('Without a password').check();
		await expect(page.getByText('Anyone who gets hold of the file')).toBeVisible();
		await expect(page.getByLabel('Password', { exact: true })).toBeDisabled();
		expect(await boxes()).toEqual(before);
		await page.getByLabel('With a password').check();
		await page.getByLabel('Password', { exact: true }).fill('short');
		expect(await boxes()).toEqual(before);
	});

	await test.step('forms open in a dialog next to their button', async () => {
		await checkDialog('Password', 'Change');
		await checkDialog('Recovery key', 'Manage');
		await checkDialog('Two-factor authentication', 'Set up');
	});
});

test('the settings link to the source code, and the licenses of the packages in the app and server', async ({
	app
}) => {
	const { context, page } = await app.register(uniqueName('licenses'));
	await page.goto(url('/settings'));
	await expect(page.getByRole('link', { name: 'Source code' })).toHaveAttribute(
		'href',
		'https://github.com/Zemanzo/plakkert'
	);

	// Once the service worker serves the app, which serves pages from its cache.
	await page.evaluate(() => navigator.serviceWorker.ready);
	await page.reload();
	expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

	const [tab] = await Promise.all([
		context.waitForEvent('page'),
		page.getByRole('link', { name: 'Open-source licenses' }).click()
	]);
	await tab.waitForLoadState();
	expect(new URL(tab.url()).pathname).toBe('/licenses.txt');
	const text = (await tab.locator('body').textContent()) ?? '';
	expect(text).toContain('This app includes the following open-source packages');
	expect(text).toContain('svelte ');
	// With its NOTICE file, which Apache-2.0 asks for.
	expect(text).toMatch(/dexie [\d.]+ \(Apache-2\.0\)/);
	expect(text).toContain('Copyright (c) 2014-2017 David Fahlander');
	// And those bundled into the server, which aren't installed with their own license files.
	expect(text).toContain('Its server also includes these.');
	expect(text).toMatch(/@modelcontextprotocol\/sdk [\d.]+ \(MIT\)/);
});
