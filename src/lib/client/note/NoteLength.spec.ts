import { describe, expect, it } from 'vitest';
import { isLongNote } from './NoteLength';

const item = (text: string) =>
	'<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label>' +
	`<div><p>${text}</p></div></li>`;
const checklist = (count: number) =>
	`<ul data-type="taskList">${Array.from({ length: count }, (_, i) => item(`Item ${i}`)).join('')}</ul><p></p>`;

describe('whether a note is long', () => {
	it.each([
		['an empty note', '<h1></h1><p></p>'],
		['a short one', '<h1>Title</h1><p>Some text</p>'],
		['a checklist that fits', checklist(6)],
		['empty lines at the end', `<p>Text</p>${'<p></p>'.repeat(20)}`],
		[
			'a long link with a short text',
			`<p><a href="https://example.com/${'a'.repeat(900)}">Link</a></p>`
		]
	])('not %s', (_, html) => {
		expect(isLongNote(html)).toBe(false);
	});

	it.each([
		['a long checklist', checklist(12)],
		['a lot of text in one paragraph', `<p>${'Some words. '.repeat(60)}</p>`],
		['many lines in one paragraph', `<p>${'Line<br>'.repeat(14)}Last</p>`],
		['many lines of code', `<pre><code class="language-js">${'let a;\n'.repeat(14)}</code></pre>`],
		['a very long note', `<p>${'Some words. '.repeat(100_000)}</p>`]
	])('%s', (_, html) => {
		expect(isLongNote(html)).toBe(true);
	});
});
