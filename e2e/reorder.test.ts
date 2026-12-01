import type { Page } from '@playwright/test';
import {
	clickNoteButton,
	closeNote,
	expect,
	newNote,
	note,
	openNote,
	openedNote,
	syncNow,
	test,
	uniqueName
} from './helpers';

const notes = (page: Page) => page.locator('[data-note-id]');

/** Drags a note with the mouse onto another one. */
async function drag(page: Page, from: string, to: string, finish = () => page.mouse.up()) {
	const source = (await note(page, from).boundingBox())!;
	const target = (await note(page, to).boundingBox())!;
	await page.mouse.move(source.x + source.width / 2, source.y + 60);
	await page.mouse.down();
	await page.mouse.move(target.x + target.width / 2, target.y + 60, { steps: 15 });
	// Let the other notes make room.
	await page.waitForTimeout(300);
	await finish();
}

test('on a touch screen, holding a note picks it up, and swiping scrolls', async ({
	app,
	browserName
}) => {
	test.skip(browserName !== 'chromium', 'Sends touches through the Chrome DevTools Protocol');
	const { page, context } = await app.register(uniqueName('touch'), {
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 700 }
	});
	for (const text of ['First', 'Second', 'Third', 'Fourth']) await newNote(page, text);
	await expect(notes(page)).toHaveText([/Fourth/, /Third/, /Second/, /First/]);

	// Playwright can only tap, so send the touches through the browser itself.
	const cdp = await context.newCDPSession(page);
	const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
		cdp.send('Input.dispatchTouchEvent', {
			type,
			touchPoints: type === 'touchEnd' ? [] : [{ x, y }]
		});
	async function swipe(fromText: string, toY: (box: { y: number }) => number, holdMs: number) {
		const box = (await note(page, fromText).boundingBox())!;
		const x = box.x + box.width / 2;
		const y = box.y + 60;
		await touch('touchStart', x, y);
		await page.waitForTimeout(holdMs);
		const end = toY(box);
		for (let i = 1; i <= 10; i++) {
			await touch('touchMove', x, y + ((end - y) * i) / 10);
			await page.waitForTimeout(16);
		}
		await page.waitForTimeout(300);
		await touch('touchEnd', x, end);
	}

	await test.step('holding a note and then moving it reorders', async () => {
		// Both are on screen.
		const target = (await note(page, 'Fourth').boundingBox())!;
		await swipe('Third', () => target.y + 60, 600);
		await expect(notes(page)).toHaveText([/Third/, /Fourth/, /Second/, /First/]);
		await expect(openedNote(page)).toHaveCount(0);
	});

	await test.step('swiping right away scrolls instead', async () => {
		const scroller = page.locator('.scroll-container');
		await swipe('Fourth', (box) => box.y - 200, 0);
		await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
		await expect(notes(page)).toHaveText([/Third/, /Fourth/, /Second/, /First/]);
		// Only the notes scroll, not the page around them.
		const pageHeight = await page.evaluate(() => document.scrollingElement!.scrollHeight);
		expect(pageHeight).toBeLessThanOrEqual(page.viewportSize()!.height);
	});
});

test('notes can be reordered by dragging them, and the order syncs', async ({ app }) => {
	const username = uniqueName('reorder');
	const { page } = await app.register(username);
	await newNote(page, 'First');
	await newNote(page, 'Second');
	await newNote(page, 'Third');
	await expect(notes(page)).toHaveText([/Third/, /Second/, /First/]);

	await test.step('dragging a note moves it, without opening it', async () => {
		await drag(page, 'First', 'Third');
		await expect(notes(page)).toHaveText([/First/, /Third/, /Second/]);
		await expect(openedNote(page)).toHaveCount(0);
	});

	await test.step('Escape cancels dragging', async () => {
		await drag(page, 'Second', 'First', async () => {
			await page.keyboard.press('Escape');
			await page.mouse.up();
		});
		await expect(notes(page)).toHaveText([/First/, /Third/, /Second/]);
		await expect(openedNote(page)).toHaveCount(0);
	});

	await test.step('Shift and the arrow keys move the selected note', async () => {
		await note(page, 'Second').focus();
		await page.keyboard.press('Shift+ArrowLeft');
		await expect(notes(page)).toHaveText([/First/, /Second/, /Third/]);
		await expect(note(page, 'Second')).toBeFocused();
		await expect(openedNote(page)).toHaveCount(0);
	});

	await test.step('clicking a note still opens it', async () => {
		await note(page, 'Third').click();
		await expect(openedNote(page)).toHaveText(/Third/);
		await page.keyboard.press('Escape');
		await expect(openedNote(page)).toHaveCount(0);
	});

	await test.step('the order stays after reloading, and new notes go first', async () => {
		await page.reload();
		await expect(notes(page)).toHaveText([/First/, /Second/, /Third/]);
		await newNote(page, 'Fourth');
		await expect(notes(page)).toHaveText([/Fourth/, /First/, /Second/, /Third/]);
	});

	await test.step('the order syncs to other devices', async () => {
		await syncNow(page);
		const other = await app.login(username);
		await expect(notes(other.page)).toHaveText([/Fourth/, /First/, /Second/, /Third/]);
	});
});

test('long notes are taller, and can be reordered along with the others', async ({ app }) => {
	const { page } = await app.register(uniqueName('tall'), {
		viewport: { width: 1300, height: 900 }
	});
	for (const text of ['Fifth', 'Fourth', 'Third']) await newNote(page, text);
	await newNote(page, `Long${'\nmore'.repeat(12)}`);
	await newNote(page, 'First');
	/** Rounded, as browsers differ in the last decimals. */
	const box = async (text: string) => {
		const { x, y, width, height } = (await note(page, text).boundingBox())!;
		return {
			x: Math.round(x),
			y: Math.round(y),
			width: Math.round(width),
			height: Math.round(height)
		};
	};
	const height = async (text: string) => (await box(text)).height;

	await test.step('a long note is as tall as two others, which go around it', async () => {
		await expect.poll(() => height('Long')).toBe(508);
		expect(await height('First')).toBe(250);
		const [first, long, third, fourth, fifth] = await Promise.all(
			['First', 'Long', 'Third', 'Fourth', 'Fifth'].map(box)
		);
		// Two or three columns, depending on the room for them next to the navigation.
		expect(long.y).toBe(first.y);
		expect(long.x).toBeGreaterThan(first.x);
		const below = third.x === first.x ? third : fourth;
		expect([below.x, below.y]).toEqual([first.x, first.y + 258]);
		expect(fifth.y).toBeGreaterThan(first.y);
	});

	await test.step('it opens from its place, and goes back there', async () => {
		const before = await box('Long');
		// The tallest it is in the first frames, before it starts to grow.
		const tallest = await note(page, 'Long').evaluate(async (element) => {
			const container = element.parentElement!;
			(element as HTMLElement).click();
			await new Promise(requestAnimationFrame);
			return container.getBoundingClientRect().height;
		});
		expect(Math.round(tallest)).toBe(508);
		await expect(openedNote(page)).toHaveCount(1);
		await page.waitForTimeout(400);
		await closeNote(page);
		await expect.poll(() => box('Long')).toEqual(before);
	});

	await test.step('dragged over it, a note does not keep changing places with it', async () => {
		const source = await box('First');
		const target = await box('Long');
		await page.mouse.move(source.x + source.width / 2, source.y + 60);
		await page.mouse.down();
		await page.mouse.move(target.x + target.width / 2, target.y + 400, { steps: 15 });
		await page.waitForTimeout(300);
		const orders = await page.evaluate(async () => {
			const seen = new Set<string>();
			for (let i = 0; i < 30; i++) {
				await new Promise(requestAnimationFrame);
				const slots = [...document.querySelectorAll<HTMLElement>('[data-slot-id]')];
				seen.add(slots.map((slot) => slot.dataset.slotId).join());
			}
			return seen.size;
		});
		expect(orders).toBe(1);
		await page.keyboard.press('Escape');
		await page.mouse.up();
		await expect(notes(page)).toHaveText([/First/, /Long/, /Third/, /Fourth/, /Fifth/]);
		// It glides back to its place, which the next step drags to.
		await expect.poll(() => box('First')).toEqual(source);
	});

	await test.step('it can be dragged to the place of another note', async () => {
		await drag(page, 'Long', 'First');
		await expect(notes(page)).toHaveText([/Long/, /First/, /Third/, /Fourth/, /Fifth/]);
		await expect.poll(() => height('Long')).toBe(508);
	});

	await test.step('with one column, notes move past it with the keyboard and by dragging', async () => {
		await page.setViewportSize({ width: 390, height: 1100 });
		await note(page, 'First').focus();
		await page.keyboard.press('Shift+ArrowUp');
		await expect(notes(page)).toHaveText([/First/, /Long/, /Third/, /Fourth/, /Fifth/]);
		// The new order shows before it's saved, and the next move goes by what's saved.
		await page.waitForTimeout(400);
		await page.keyboard.press('Shift+ArrowDown');
		await expect(notes(page)).toHaveText([/Long/, /First/, /Third/, /Fourth/, /Fifth/]);
		await page.waitForTimeout(400);
		await drag(page, 'First', 'Long');
		await expect(notes(page)).toHaveText([/First/, /Long/, /Third/, /Fourth/, /Fifth/]);
	});

	await test.step('hidden, it is like any other note', async () => {
		await page.setViewportSize({ width: 1300, height: 900 });
		await openNote(page, 'Long');
		await clickNoteButton(page, 'Hide when closed');
		await page.locator('#hideOptions input[type=checkbox]').check();
		await closeNote(page);
		const hidden = notes(page).nth(1);
		await expect(hidden).not.toContainText('Long');
		await expect.poll(async () => Math.round((await hidden.boundingBox())!.height)).toBe(250);
	});
});

test('on a narrow screen, checklist items can still be reordered by their handles', async ({
	app
}) => {
	const { page } = await app.register(uniqueName('checklist'), {
		viewport: { width: 375, height: 700 }
	});
	await newNote(page, '[ ] Apples\nPears\nMilk');
	await openNote(page, 'Apples');
	const items = page.locator('.isFocused ul[data-type="taskList"] > li');
	await expect(items).toHaveText([/Apples/, /Pears/, /Milk/]);

	await test.step('the handles are inside the note', async () => {
		const editor = (await page.locator('.isFocused .ProseMirror').boundingBox())!;
		const card = (await openedNote(page).boundingBox())!;
		const handles = openedNote(page).getByRole('button', { name: 'Drag to reorder' });
		await expect(handles).toHaveCount(3);
		for (const handle of await handles.all()) {
			await expect(handle).toBeInViewport({ ratio: 1 });
			const box = (await handle.boundingBox())!;
			expect(box.x).toBeGreaterThanOrEqual(Math.max(card.x, editor.x - 1));
			expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
		}
	});

	await test.step('dragging a handle moves the item', async () => {
		const handle = (await items
			.nth(2)
			.getByRole('button', { name: 'Drag to reorder' })
			.boundingBox())!;
		const target = (await items.nth(0).boundingBox())!;
		await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
		await page.mouse.down();
		await page.mouse.move(handle.x + handle.width / 2, target.y + 2, { steps: 15 });
		await page.waitForTimeout(300);
		await page.mouse.up();
		await expect(items).toHaveText([/Milk/, /Apples/, /Pears/]);
	});

	await test.step('closed, the items keep no room for handles, on any screen', async () => {
		await closeNote(page);
		const closed = note(page, 'Milk');
		for (const width of [375, 1280]) {
			await page.setViewportSize({ width, height: 700 });
			const editor = (await closed.locator('.ProseMirror').boundingBox())!;
			const checkbox = (await closed.locator('li label').first().boundingBox())!;
			expect(checkbox.x - editor.x).toBeLessThan(2);
		}
	});
});
