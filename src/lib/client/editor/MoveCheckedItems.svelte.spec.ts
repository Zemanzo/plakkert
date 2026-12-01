import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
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

	it('moves an item back to where it was, also after closing the note', () => {
		const first = edit(list(item('A'), item('B'), item('C'), item('D')));
		toggle('B');
		toggle('A');
		expect(items()).toEqual(['C', 'D', 'B ✓', 'A ✓']);

		const html = first.getHTML();
		first.destroy();
		document.body.replaceChildren();
		const reopened = edit(html);
		expect(reopened.getHTML()).toBe(html);
		toggle('B');
		expect(items()).toEqual(['B', 'C', 'D', 'A ✓']);
		toggle('A');
		expect(items()).toEqual(['A', 'B', 'C', 'D']);
		// Nothing is left of it in the note.
		expect(reopened.getHTML()).not.toContain('data-position');
	});

	it('undoes and redoes checking and unchecking in one step each', () => {
		// With the empty line at the end, which the first edit would otherwise add.
		const editor = edit(list(item('A'), item('B'), item('C')) + '<p></p>');
		const original = editor.getHTML();
		toggle('A');
		const checked = editor.getHTML();
		editor.commands.undo();
		expect(editor.getHTML()).toBe(original);
		editor.commands.redo();
		expect(editor.getHTML()).toBe(checked);

		editor.view.dispatch(closeHistory(editor.state.tr));
		toggle('A');
		expect(editor.getHTML()).toBe(original);
		editor.commands.undo();
		expect(editor.getHTML()).toBe(checked);
		toggle('A');
		expect(items()).toEqual(['A', 'B', 'C']);
	});

	it('keeps the caret in an item that moves back', () => {
		const editor = edit(list(item('One'), item('Two'), item('Three')));
		toggle('One');
		// In between the letters of the item that was moved down.
		let pos = 0;
		editor.state.doc.descendants((node, at) => {
			if (node.text === 'One') pos = at + 2;
		});
		editor.commands.setTextSelection(pos);
		toggle('One');
		expect(items()).toEqual(['One', 'Two', 'Three']);
		const { selection } = editor.state;
		expect(selection.$from.parent.textContent).toBe('One');
		expect(selection.$from.parentOffset).toBe(2);
	});

	it('gives the new item no position when an item is split', () => {
		const editor = edit(list(item('A'), item('B')));
		toggle('A');
		editor.commands.focus('end');
		editor.state.doc.descendants((node, at) => {
			if (node.text === 'A') editor.commands.setTextSelection(at + 1);
		});
		editor.commands.splitListItem('taskItem');
		expect(editor.getHTML().match(/data-position/g)).toHaveLength(1);
	});

	it('forgets where an item was when it is unchecked while turned off', () => {
		let enabled = true;
		const element = document.body.appendChild(document.createElement('div'));
		editor = new Editor({
			element,
			extensions: [...extensions, MoveCheckedItems.configure({ enabled: () => enabled })],
			content: list(item('A'), item('B'), item('C'))
		});
		toggle('A');
		enabled = false;
		toggle('A');
		expect(items()).toEqual(['B', 'C', 'A']);
		expect(editor.getHTML()).not.toContain('data-position');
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
