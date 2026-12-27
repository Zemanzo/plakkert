import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { extensions } from './Extensions';
import { formatSelection } from './SelectContent';

let editor: Editor | undefined;
afterEach(() => {
	editor?.destroy();
	document.body.replaceChildren();
});

function edit(content: string) {
	const element = document.body.appendChild(document.createElement('div'));
	return (editor = new Editor({ element, extensions, content }));
}

const texts = (selector: string) =>
	[...document.querySelectorAll(`.ProseMirror ${selector}`)].map((item) => item.textContent);

describe('formatting everything, selected with Ctrl+A', () => {
	it.each(['<h1>Title</h1><p>Text</p><p></p>', '<p>Title</p><p>Text</p>'])(
		'turns %s into lists and back, without empty items',
		(content) => {
			const editor = edit(content);
			for (let i = 0; i < 2; i++) {
				editor.commands.selectAll();
				formatSelection(editor).toggleBulletList().run();
				expect(texts('ul:not([data-type]) > li')).toEqual(['Title', 'Text']);

				editor.commands.selectAll();
				formatSelection(editor).toggleTaskList().run();
				expect(texts('ul[data-type=taskList] > li p')).toEqual(['Title', 'Text']);

				editor.commands.selectAll();
				formatSelection(editor).toggleTaskList().run();
				expect(texts('li')).toEqual([]);
				expect(texts('p').filter(Boolean)).toEqual(['Title', 'Text']);
			}
		}
	);

	it('formats an empty note', () => {
		const editor = edit('<p></p>');
		editor.commands.selectAll();
		formatSelection(editor).toggleTaskList().run();
		expect(texts('ul[data-type=taskList] > li p')).toEqual(['']);
	});
});

it('leaves any other selection as it is', () => {
	const editor = edit('<p>One</p><p>Two</p>');
	editor.commands.setTextSelection({ from: 2, to: 3 });
	formatSelection(editor).toggleBold().run();
	expect(editor.getHTML()).toBe('<p>O<strong>n</strong>e</p><p>Two</p>');
});
