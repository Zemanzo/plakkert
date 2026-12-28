import type { Page } from '@playwright/test';
import {
	closeNote,
	expect,
	newNote,
	note,
	openedNote,
	openNote,
	openSharing,
	share,
	syncNow,
	test,
	uniqueName,
	url
} from './helpers';

const PHONE = { hasTouch: true, isMobile: true, viewport: { width: 390, height: 760 } };

const button = (page: Page, name: string) =>
	openedNote(page).getByRole('button', { name, exact: true });
const editor = (page: Page) => openedNote(page).locator('.ProseMirror');

test('undoing and redoing with buttons', async ({ app }) => {
	const { page } = await app.register(uniqueName('undo'));
	await newNote(page, 'Original');
	await openNote(page, 'Original');
	await expect(button(page, 'Undo')).toBeDisabled();
	await expect(button(page, 'Redo')).toBeDisabled();

	await editor(page).click();
	await page.keyboard.press('Control+End');
	await page.keyboard.type(' changed');
	await button(page, 'Undo').click();
	await expect(editor(page)).toHaveText('Original');
	await expect(button(page, 'Undo')).toBeDisabled();
	await expect(editor(page)).toBeFocused();

	await button(page, 'Redo').click();
	await expect(editor(page)).toHaveText('Original changed');
	await expect(button(page, 'Redo')).toBeDisabled();

	// What was undone is saved, also when the note is closed right after.
	await button(page, 'Undo').click();
	await closeNote(page);
	await page.reload();
	await expect(note(page, 'Original')).toBeVisible();
	await expect(note(page, 'Original changed')).toHaveCount(0);
});

test('formatting with buttons', async ({ app }) => {
	const { page } = await app.register(uniqueName('format'));
	await newNote(page, 'Some text');
	await openNote(page, 'Some text');
	await editor(page).click();
	await page.keyboard.press('Control+A');

	await test.step('a button shows whether its format is on', async () => {
		await button(page, 'Bold').click();
		await expect(editor(page).locator('strong')).toHaveText('Some text');
		await expect(button(page, 'Bold')).toHaveAttribute('aria-pressed', 'true');
		await button(page, 'Bold').click();
		await expect(editor(page).locator('strong')).toHaveCount(0);
		await expect(button(page, 'Bold')).toHaveAttribute('aria-pressed', 'false');
	});

	await test.step('lists can be turned into each other', async () => {
		await button(page, 'Bullet list').click();
		await expect(editor(page).locator('ul:not([data-type]) li')).toHaveText(['Some text']);
		await button(page, 'Checklist').click();
		await expect(editor(page).locator('ul[data-type=taskList] li')).toHaveCount(1);
		await button(page, 'Checklist').click();
		await expect(editor(page).locator('li')).toHaveCount(0);
	});

	await test.step('links can be added, changed and removed', async () => {
		await page.keyboard.press('Control+A');
		await button(page, 'Link').click();
		const input = page.getByLabel('Link to');
		await expect(input).toBeFocused();
		await input.fill('javascript:alert(1)');
		await page.keyboard.press('Enter');
		await expect(page.getByText('That link can’t be used here.')).toBeVisible();
		await input.fill('example.com');
		await page.keyboard.press('Enter');
		await expect(input).toBeHidden();
		await expect(editor(page).locator('a')).toHaveAttribute('href', 'https://example.com');
		await expect(editor(page)).toBeFocused();

		await button(page, 'Link').click();
		await expect(input).toHaveValue('https://example.com');
		await button(page, 'Remove link').click();
		await expect(editor(page).locator('a')).toHaveCount(0);
		await expect(editor(page)).toHaveText('Some text');
	});
});

test('a second-level heading takes the same room as a title', async ({ app }) => {
	const { page } = await app.register(uniqueName('headings'));
	await newNote(page, 'Heading');
	await openNote(page, 'Heading');
	await editor(page).click();

	/** The room around the heading at the top of the note, and whether the note scrolls. */
	const layout = () =>
		editor(page).evaluate((element) => {
			const section = element.parentElement!;
			const { marginTop, marginBottom, lineHeight, fontSize } = getComputedStyle(
				element.firstElementChild!
			);
			return {
				top: element.firstElementChild!.getBoundingClientRect().top,
				marginTop,
				marginBottom,
				lineHeight: (parseFloat(lineHeight) / parseFloat(fontSize)).toFixed(2),
				scrolls: section.scrollHeight > section.clientHeight
			};
		});

	await button(page, 'Heading 1').click();
	await expect(editor(page).locator('h1')).toHaveText('Heading');
	const title = await layout();
	expect(title.scrolls).toBe(false);

	await button(page, 'Heading 2').click();
	await expect(editor(page).locator('h2')).toHaveText('Heading');
	expect(await layout()).toEqual(title);
});

test('a short note doesn’t scroll, whatever it starts with', async ({ app }) => {
	const { page } = await app.register(uniqueName('scroll'));
	await newNote(page, 'Short');
	await openNote(page, 'Short');
	await editor(page).click();

	for (const [name, selector] of [
		['Heading 1', 'h1'],
		['Heading 2', 'h2'],
		['Heading 3', 'h3'],
		['Code block', 'pre']
	]) {
		await button(page, name).click();
		await expect(editor(page).locator(selector)).toHaveText('Short');
		const overflow = await editor(page).evaluate(
			({ parentElement: section }) => section!.scrollHeight - section!.clientHeight
		);
		expect.soft(overflow, name).toBe(0);
	}
});

test('the formatting buttons can be turned off in the settings', async ({ app }) => {
	const { page } = await app.register(uniqueName('noformat'));
	await newNote(page, 'Plain');
	const toolbar = openedNote(page).getByRole('toolbar', { name: 'Formatting' });
	await openNote(page, 'Plain');
	await expect(toolbar).toBeVisible();
	await closeNote(page);

	await page.goto(url('/settings'));
	await page.getByLabel('Show formatting buttons').setChecked(false);
	await page.getByRole('button', { name: 'Save Changes' }).click();
	await expect(page.getByText('All changes saved.')).toBeVisible();

	await page.goto(url('/'));
	await openNote(page, 'Plain');
	await expect(button(page, 'Undo')).toBeVisible();
	await expect(toolbar).toHaveCount(0);
	// Markdown still formats.
	await editor(page).click();
	await page.keyboard.press('Control+End');
	await page.keyboard.type(' **bold** ');
	await expect(editor(page).locator('strong')).toHaveText('bold');
});

test('on a phone, formatting only shows while typing, and keeps the keyboard', async ({ app }) => {
	const { page } = await app.register(uniqueName('phone'), PHONE);
	await newNote(page, 'Phone note');
	await openNote(page, 'Phone note');
	const toolbar = openedNote(page).getByRole('toolbar', { name: 'Formatting' });

	await test.step('not while reading', async () => {
		await expect(editor(page)).not.toBeFocused();
		await expect(toolbar).toBeHidden();
		// Nothing to undo, and trying doesn't bring up the keyboard either.
		await button(page, 'Undo').tap({ force: true });
		await expect(editor(page)).not.toBeFocused();
	});

	await test.step('while typing, also at the end of the row', async () => {
		await editor(page).tap();
		await expect(toolbar).toBeVisible();
		await button(page, 'Checklist').tap();
		await expect(editor(page).locator('ul[data-type=taskList]')).toHaveCount(1);
		await expect(editor(page)).toBeFocused();
		await button(page, 'Undo').tap();
		await expect(editor(page).locator('ul[data-type=taskList]')).toHaveCount(0);
		await expect(editor(page)).toBeFocused();
		// One that can't do anything leaves the keyboard alone too.
		await button(page, 'Undo').tap({ force: true });
		await expect(editor(page)).toBeFocused();
		await button(page, 'Code block').tap();
		await expect(editor(page).locator('pre')).toHaveCount(1);
		await button(page, 'Code block').tap();
	});

	await test.step('list items can be nested, without a Tab key', async () => {
		await expect(button(page, 'Indent')).toHaveCount(0);
		await button(page, 'Bullet list').tap();
		// Nothing to nest the first item under, and trying keeps the keyboard.
		await expect(button(page, 'Indent')).toHaveAttribute('aria-disabled', 'true');
		await button(page, 'Indent').tap({ force: true });
		await expect(editor(page)).toBeFocused();

		// The caret goes to the end of the item.
		await editor(page)
			.locator('li p')
			.evaluate((item) => getSelection()!.collapse(item, item.childNodes.length));
		await page.keyboard.press('Enter');
		await button(page, 'Indent').tap();
		await page.keyboard.type('Nested');
		await expect(editor(page).locator('li li')).toHaveText(['Nested']);
		await expect(button(page, 'Outdent')).toBeInViewport({ ratio: 1 });
		await button(page, 'Outdent').tap();
		await expect(editor(page).locator('li li')).toHaveCount(0);
		await expect(editor(page).locator('li')).toHaveText(['Phone note', 'Nested']);
		await expect(button(page, 'Outdent')).toHaveAttribute('aria-disabled', 'true');
		await expect(editor(page)).toBeFocused();
		await button(page, 'Bullet list').tap();
		await expect(button(page, 'Indent')).toHaveCount(0);
	});

	await test.step('and while typing a link', async () => {
		await button(page, 'Link').tap();
		const input = page.getByLabel('Link to');
		await expect(input).toBeFocused();
		const box = (await page.locator('#linkOptions').boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport.width);
		// Tapping next to the field, which takes the focus away from it, doesn't close it.
		await page.locator('#linkOptions').tap({ position: { x: 3, y: 3 } });
		await expect(input).toBeVisible();
		await input.fill('example.com');
		await page.getByRole('button', { name: 'Save', exact: true }).tap();
		await expect(editor(page).locator('a')).toHaveAttribute('href', 'https://example.com');
	});

	await test.step('with the keyboard up, the note gets the room of its options', async () => {
		const options = button(page, 'Archive');
		await expect(options).toBeVisible();
		// As the keyboard does.
		await page.setViewportSize({ width: 390, height: 430 });
		await expect(toolbar).toBeInViewport();
		await expect(options).toBeHidden();
		await page.setViewportSize(PHONE.viewport);
		await expect(options).toBeVisible();
	});

	await test.step('the header fits on a narrow phone', async () => {
		await page.setViewportSize({ width: 320, height: 640 });
		for (const name of ['Back to notes', 'Undo', 'Redo']) {
			await expect(button(page, name)).toBeInViewport({ ratio: 1 });
		}
	});
});

test('notes that can’t be edited have no buttons for it', async ({ app }) => {
	const bob = uniqueName('bob');
	const a = await app.register(uniqueName('alice'));
	const b = await app.register(bob);
	await newNote(a.page, 'View only');
	await openSharing(a.page, 'View only');
	await share(a.page, bob, 'view');
	await expect(a.page.locator('#shareOptions li', { hasText: bob })).toBeVisible();

	await syncNow(b.page);
	await openNote(b.page, 'View only');
	await expect(button(b.page, 'Undo')).toHaveCount(0);
	await expect(openedNote(b.page).getByRole('toolbar')).toHaveCount(0);
});
