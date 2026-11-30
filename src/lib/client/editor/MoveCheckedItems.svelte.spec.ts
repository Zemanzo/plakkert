import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { extensions } from './Extensions';
import { MoveCheckedItems } from './MoveCheckedItems';

let editor: Editor | undefined;
afterEach(() => {
	editor?.destroy();
	document.body.replaceChildren();
});

const item = (text: string, checked = false) =>
	`<li data-type="taskItem" data-checked="${checked}"><p>${text}</p></li>`;
const list = (...items: string[]) => `<ul data-type="taskList">${items.join('')}</ul>`;

function edit(content: string, enabled = true) {
	const element = document.body.appendChild(document.createElement('div'));
	editor = new Editor({
		element,
		extensions: [...extensions, MoveCheckedItems.configure({ enabled: () => enabled })],
		content
	});
	return editor;
}

/** The items of the first checklist, with ✓ for checked ones. */
const items = (selector = '.ProseMirror > ul') =>
	[...document.querySelector(selector)!.querySelectorAll(':scope > li')].map(
		(li) =>
			(li.querySelector(':scope > div > p')!.textContent ?? '') +
			((li as HTMLElement).dataset.checked === 'true' ? ' ✓' : '')
	);

/** Ticks the box of the item with this text, as a click would. */
function toggle(text: string) {
	const li = [...document.querySelectorAll('li')].find(
		(li) => li.querySelector(':scope > div > p')?.textContent === text
	)!;
	li.querySelector<HTMLInputElement>(':scope > label input')!.click();
}

describe('moving checked items down', () => {
	it('moves a checked item to the bottom, below items checked before', () => {
		edit(list(item('A'), item('B'), item('C'), item('D', true)));
		toggle('B');
		expect(items()).toEqual(['A', 'C', 'D ✓', 'B ✓']);
	});

	it('moves an unchecked item back up, below the items that are not checked', () => {
		edit(list(item('A'), item('B'), item('C', true), item('D', true)));
		toggle('D');
		expect(items()).toEqual(['A', 'B', 'D', 'C ✓']);
	});

	it('moves an unchecked item to the top when nothing else is unchecked', () => {
		edit(list(item('A', true), item('B', true)));
		toggle('B');
		expect(items()).toEqual(['B', 'A ✓']);
	});

	it('leaves items that are already in place', () => {
		edit(list(item('A'), item('B')));
		toggle('B');
		expect(items()).toEqual(['A', 'B ✓']);
		toggle('B');
		expect(items()).toEqual(['A', 'B']);
	});

	it('moves nested items within their own list, and an item with what is nested in it', () => {
		edit(
			list(
				`<li data-type="taskItem" data-checked="false"><p>A</p>${list(item('A1'), item('A2'))}</li>`,
				item('B')
			)
		);
		toggle('A1');
		expect(items('.ProseMirror > ul > li > div > ul')).toEqual(['A2', 'A1 ✓']);
		toggle('A');
		expect(items()).toEqual(['B', 'A ✓']);
		expect(items('.ProseMirror > ul > li:last-child > div > ul')).toEqual(['A2', 'A1 ✓']);
	});

	it('is undone in one step, back where it was', () => {
		edit(list(item('A'), item('B'), item('C')));
		toggle('A');
		expect(items()).toEqual(['B', 'C', 'A ✓']);
		editor!.commands.undo();
		expect(items()).toEqual(['A', 'B', 'C']);
	});

	it('leaves the list alone while typing', () => {
		edit(list(item('A', true), item('B')));
		editor!.commands.insertContentAt(3, 'x');
		expect(items()).toEqual(['xA ✓', 'B']);
	});

	it('does nothing when turned off', () => {
		edit(list(item('A'), item('B')), false);
		toggle('A');
		expect(items()).toEqual(['A ✓', 'B']);
	});
});
