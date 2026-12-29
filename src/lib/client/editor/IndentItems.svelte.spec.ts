import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { extensions } from './Extensions';
import { canIndent, canOutdent, indentItems, isInList, outdentItems } from './IndentItems';

let editor: Editor | undefined;
afterEach(() => {
	editor?.destroy();
	document.body.replaceChildren();
});

const LISTS = {
	bullet: (...items: string[]) => `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`,
	numbered: (...items: string[]) => `<ol>${items.map((item) => `<li>${item}</li>`).join('')}</ol>`,
	checklist: (...items: string[]) =>
		`<ul data-type="taskList">${items.map((item) => `<li data-type="taskItem">${item}</li>`).join('')}</ul>`
};
const { bullet, checklist } = LISTS;

/** Opens the content with everything from the text `from` up to the text `to` selected. */
function edit(content: string, from: string, to = from) {
	const element = document.body.appendChild(document.createElement('div'));
	editor = new Editor({ element, extensions, content });
	const positionOf = (text: string) => {
		let found = -1;
		editor!.state.doc.descendants((node, pos) => {
			if (node.text === text) found = pos;
		});
		return found;
	};
	editor.commands.setTextSelection({ from: positionOf(from), to: positionOf(to) });
	return editor;
}

/** The note as e.g. `bulletList(A bulletList(B))`. */
function outline({ state }: Editor) {
	const describeNode = (node: Node): string => {
		if (node.isTextblock) return node.textContent;
		const children = node.children.map(describeNode).filter(Boolean).join(' ');
		return node.type.name.endsWith('List') ? `${node.type.name}(${children})` : children;
	};
	return describeNode(state.doc);
}

describe.each(Object.entries(LISTS))('in a %s', (_name, list) => {
	it('moves an item in and back out', () => {
		const editor = edit(list('<p>A</p>', '<p>B</p>', '<p>C</p>'), 'B');
		const before = outline(editor);
		const name = before.split('(')[0];
		expect([canIndent(editor), canOutdent(editor)]).toEqual([true, false]);

		indentItems(editor);
		expect(outline(editor)).toBe(`${name}(A ${name}(B) C)`);
		expect([canIndent(editor), canOutdent(editor)]).toEqual([false, true]);

		outdentItems(editor);
		expect(outline(editor)).toBe(before);
	});

	it('can’t move the first item, or an item out of the outer list', () => {
		const editor = edit(list('<p>A</p>', '<p>B</p>'), 'A');
		const before = outline(editor);
		expect([canIndent(editor), canOutdent(editor)]).toEqual([false, false]);
		indentItems(editor);
		outdentItems(editor);
		expect(outline(editor)).toBe(before);
	});

	it('moves all selected items', () => {
		const editor = edit(list('<p>A</p>', '<p>B</p>', '<p>C</p>'), 'B', 'C');
		const before = outline(editor);
		const name = before.split('(')[0];
		indentItems(editor);
		expect(outline(editor)).toBe(`${name}(A ${name}(B C))`);
		outdentItems(editor);
		expect(outline(editor)).toBe(before);
	});
});

describe('in a list nested in one of another kind', () => {
	const items = ['<p>B</p>', `<p>C</p>${checklist('<p>D</p>')}`, '<p>E</p>'];

	it('moves an item to the outer list, with the items below it nested in it', () => {
		const editor = edit(bullet(`<p>A</p>${checklist(...items)}`, '<p>F</p>'), 'C');
		outdentItems(editor);
		expect(outline(editor)).toBe('bulletList(A taskList(B) C taskList(D E) F)');
		expect(editor.state.selection.$from.parent.textContent).toBe('C');
	});

	it('moves all selected items', () => {
		const editor = edit(checklist(`<p>A</p>${bullet('<p>B</p>', '<p>C</p>')}`), 'B', 'C');
		outdentItems(editor);
		expect(outline(editor)).toBe('taskList(A B C)');
	});

	it('doesn’t check an item because the one around it was', () => {
		const checked = checklist(`<p>A</p>${bullet('<p>B</p>')}`).replace(
			'"taskItem"',
			'"taskItem" data-checked="true"'
		);
		const editor = edit(checked, 'B');
		outdentItems(editor);
		const list = editor.state.doc.firstChild!;
		expect(list.children.map((item) => item.attrs.checked)).toEqual([true, false]);
	});
});

it('does nothing outside of lists', () => {
	const editor = edit(`<p>Text</p>${bullet('<p>A</p>')}`, 'Text');
	expect([isInList(editor), canIndent(editor), canOutdent(editor)]).toEqual([false, false, false]);
	indentItems(editor);
	outdentItems(editor);
	expect(outline(editor)).toBe('Text bulletList(A)');
});
