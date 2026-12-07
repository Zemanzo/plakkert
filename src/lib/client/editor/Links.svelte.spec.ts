import { afterEach, describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import { extensions } from './Extensions';
import { setLink, toHref } from './Links';

let editor: Editor | undefined;
afterEach(() => {
	editor?.destroy();
	document.body.replaceChildren();
});

function edit(content: string, from: number, to = from) {
	const element = document.body.appendChild(document.createElement('div'));
	editor = new Editor({ element, extensions, content });
	editor.commands.setTextSelection({ from, to });
	return editor;
}

const anchor = (href: string, text: string) =>
	`<a target="_blank" rel="noopener noreferrer" href="${href}">${text}</a>`;

describe('what is typed as a link', () => {
	it.each([
		[' example.com/page ', 'https://example.com/page'],
		['//example.com', 'https://example.com'],
		['localhost:3000', 'https://localhost:3000'],
		['http://example.com', 'http://example.com'],
		['me@example.com', 'mailto:me@example.com'],
		['mailto:me@example.com', 'mailto:me@example.com'],
		['example.com/@me', 'https://example.com/@me']
	])('%s becomes %s', (typed, href) => {
		expect(toHref(typed)).toBe(href);
	});
});

describe('linking', () => {
	it('links the selected text', () => {
		const editor = edit('<p>See this page</p>', 5, 9);
		expect(setLink(editor, 'example.com')).toBe(true);
		expect(editor.getHTML()).toBe(`<p>See ${anchor('https://example.com', 'this')} page</p>`);
	});

	it('changes the whole link the caret is in', () => {
		const editor = edit(`<p>See ${anchor('https://example.com', 'this')} page</p>`, 7);
		expect(setLink(editor, 'example.org')).toBe(true);
		expect(editor.getHTML()).toBe(`<p>See ${anchor('https://example.org', 'this')} page</p>`);
	});

	it('adds what was typed when nothing is selected, and what’s typed next isn’t in it', () => {
		const editor = edit('<p>See .</p>', 5);
		expect(setLink(editor, 'example.com')).toBe(true);
		editor.view.dispatch(editor.state.tr.insertText(' now'));
		expect(editor.getHTML()).toBe(
			`<p>See ${anchor('https://example.com', 'example.com')} now.</p>`
		);
	});

	it('refuses links that run code, whether or not text is selected', () => {
		const editor = edit('<p>See this page</p>', 5, 9);
		expect(setLink(editor, 'javascript:alert(1)')).toBe(false);
		editor.commands.setTextSelection(5);
		expect(setLink(editor, 'JavaScript:alert(1)')).toBe(false);
		expect(editor.getHTML()).toBe('<p>See this page</p>');
	});

	it('doesn’t work in a code block', () => {
		const editor = edit('<pre><code>let a</code></pre>', 1, 4);
		expect(setLink(editor, 'example.com')).toBe(false);
	});
});
