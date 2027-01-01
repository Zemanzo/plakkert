import { Editor } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import { extensions } from '../editor/Extensions';
import { replaceContent } from '../editor/ReplaceContent';
import { mergeNoteData } from './MergeNotes';

const data = (content: string, color = 'yellow') => ({ content, meta: { color } });
const p = (...lines: string[]) => lines.map((line) => `<p>${line}</p>`).join('');
/** A checklist; items that start with "x " are checked. */
const list = (...items: string[]) =>
	`<ul data-type="taskList">${items
		.map((item) => {
			const checked = item.startsWith('x ');
			const text = checked ? item.slice(2) : item;
			return `<li data-type="taskItem" data-checked="${checked}"><p>${text}</p></li>`;
		})
		.join('')}</ul>`;

/** What a note says, a line each, with checked items marked. */
function lines(html: string) {
	const body = new DOMParser().parseFromString(html, 'text/html').body;
	return [...body.querySelectorAll('p, h1, h2, h3, pre')].map((line) => {
		const item = line.closest('li[data-checked]');
		return (item?.getAttribute('data-checked') === 'true' ? 'x ' : '') + line.textContent;
	});
}

function merge(base: string, mine: string, theirs: string, prefer: 'mine' | 'theirs' = 'mine') {
	const merged = mergeNoteData(data(base), data(mine), data(theirs), prefer);
	return { lines: lines(merged.data.content), leftOut: merged.leftOut?.content ?? null };
}
const merged = (...expected: string[]) => ({ lines: expected, leftOut: null });

describe('mergeNoteData', () => {
	it('takes the version that changed, as it is, when only one did', () => {
		const [base, changed] = [data(p('a')), data(p('b'))];
		expect(mergeNoteData(base, changed, base, 'theirs')).toEqual({ data: changed, leftOut: null });
		expect(mergeNoteData(base, base, changed, 'mine').data).toBe(changed);
		expect(mergeNoteData(base, data(p('b')), changed, 'theirs').data).toBe(changed);
	});

	it('merges a color with a change to the text', () => {
		const base = data(p('a'));
		const result = mergeNoteData(base, data(p('a'), 'blue'), data(p('a b')), 'mine');
		expect(result).toEqual({ data: data(p('a b'), 'blue'), leftOut: null });
		// Both changed the color: no reason for a copy.
		expect(mergeNoteData(base, data(p('a'), 'blue'), data(p('a'), 'red'), 'theirs')).toEqual({
			data: data(p('a'), 'red'),
			leftOut: null
		});
	});

	it('merges changes to different lines', () => {
		expect(
			merge(p('one', 'two', 'three'), p('one!', 'two', 'three'), p('one', 'two', '3'))
		).toEqual(merged('one!', 'two', '3'));
		expect(merge(p('one', 'two'), p('zero', 'one', 'two'), p('one'))).toEqual(
			merged('zero', 'one')
		);
	});

	it('keeps what both added in the same place', () => {
		expect(merge(list('milk'), list('milk', 'eggs'), list('milk', 'bread', 'jam'))).toEqual(
			merged('milk', 'bread', 'jam', 'eggs')
		);
		expect(merge(p('Plan'), p('Plan laptop'), p('Plan phone'))).toEqual(
			merged('Plan phone laptop')
		);
	});

	it('merges changes to different words of a line, with their formatting', () => {
		const result = mergeNoteData(
			data(p('call Ann about the car')),
			data(p('call <strong>Ann</strong> about the car')),
			data(p('call Ann about the red car')),
			'mine'
		);
		expect(result).toEqual({
			data: data(p('call <strong>Ann</strong> about the red car')),
			leftOut: null
		});
	});

	it('merges checking an item with changes to the list', () => {
		expect(merge(list('milk', 'eggs'), list('x milk', 'eggs'), list('milk 2x', 'eggs'))).toEqual(
			merged('x milk 2x', 'eggs')
		);
		// Checked items can move down. Both checked the same one, and one of them another.
		expect(
			merge(
				list('milk', 'eggs', 'jam'),
				list('eggs', 'jam', 'x milk'),
				list('jam', 'x milk', 'x eggs')
			)
		).toEqual(merged('jam', 'x milk', 'x eggs'));
	});

	it('merges nested lists', () => {
		const nested = (...items: string[]) =>
			`<ul><li><p>Food</p><ul>${items.map((item) => `<li><p>${item}</p></li>`).join('')}</ul></li></ul>`;
		expect(merge(nested('a', 'b'), nested('a', 'b', 'c'), nested('b'))).toEqual(
			merged('Food', 'b', 'c')
		);
	});

	it('keeps a line that one changed and the other removed', () => {
		expect(merge(p('one', 'two words'), p('one'), p('one', 'two more words'))).toEqual(
			merged('one', 'two more words')
		);
	});

	it('leaves one out when both changed the same words, and merges the rest', () => {
		const base = p('buy milk today', 'end');
		const mine = p('buy bread today', 'end');
		const theirs = p('buy eggs today', 'the end');
		expect(merge(base, mine, theirs, 'mine')).toEqual({
			lines: ['buy bread today', 'the end'],
			leftOut: theirs
		});
		expect(merge(base, mine, theirs, 'theirs')).toEqual({
			lines: ['buy eggs today', 'the end'],
			leftOut: mine
		});
	});

	it('leaves one out when a word was added in what the other removed', () => {
		const result = merge(p('a b c d e f'), p('a f'), p('a b c new d e f'), 'mine');
		expect(result.leftOut).toBe(p('a b c new d e f'));
	});

	it('only chooses when it isn’t known what both were made from', () => {
		expect(mergeNoteData(null, data(p('a')), data(p('b')), 'mine')).toEqual({
			data: data(p('a')),
			leftOut: data(p('b'))
		});
		expect(mergeNoteData(null, data(p('a')), data(p('a')), 'mine').leftOut).toBeNull();
	});

	// Whatever two people do, no word of either may be gone without a copy, unless one removed it.
	it('never loses a word that was added', () => {
		let seed = 1;
		const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
		let added = 0;
		const edit = (from: string[][]) => {
			const note = from.map((line) => [...line]);
			for (let n = 1 + random(4); n > 0; n--) {
				const line = note[random(note.length)];
				const kind = random(5);
				if (kind === 0) note.splice(random(note.length + 1), 0, [`new${added++}`, `new${added++}`]);
				else if (kind === 1 && note.length > 1) note.splice(random(note.length), 1);
				else if (kind === 2 && line.length > 1) line.splice(random(line.length), 1);
				else if (kind === 3) line[random(line.length)] = `new${added++}`;
				else line.splice(random(line.length + 1), 0, `new${added++}`);
			}
			return note;
		};
		const html = (note: string[][]) => p(...note.map((line) => line.join(' ')));
		const newWords = (text: string): string[] => text.match(/new\d+/g) ?? [];
		for (let round = 0; round < 1500; round++) {
			const base = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => `w${i}${j}`));
			const [mine, theirs] = [html(edit(base)), html(edit(base))];
			const result = mergeNoteData(data(html(base)), data(mine), data(theirs), 'mine');
			const kept = newWords(result.data.content + (result.leftOut?.content ?? ''));
			const missing = newWords(mine + theirs).filter((word) => !kept.includes(word));
			expect(missing, `${html(base)}\n${mine}\n${theirs}\n${result.data.content}`).toEqual([]);
		}
	});
});

describe('replaceContent', () => {
	it('replaces only what differs, so the caret stays in place, and undo leaves it', () => {
		let updates = 0;
		const editor = new Editor({ extensions, content: p('one', 'two'), onUpdate: () => updates++ });
		editor.commands.insertContentAt(9, '!');
		editor.commands.setTextSelection(9);
		expect(updates).toBe(1);
		replaceContent(editor, p('zero', 'one more', 'two!'));
		expect(editor.getHTML()).toBe(p('zero', 'one more', 'two!'));
		expect(editor.state.selection.$from.parent.textContent).toBe('two!');
		expect(editor.state.selection.$from.parentOffset).toBe(3);
		expect(updates).toBe(1);
		editor.commands.undo();
		expect(editor.getHTML()).toBe(p('zero', 'one more', 'two'));
		editor.destroy();
	});

	it('ends up with the other version, whatever changed', () => {
		const versions = [
			p('aa'),
			p('a'),
			p('aaa', 'b'),
			'<h1>aa</h1>' + list('b', 'c'),
			list('x c', 'b', 'd') + p('b'),
			'<ul><li><p>c</p><ul><li><p>d</p></li></ul></li></ul>',
			'<pre><code class="language-plaintext">c\nd</code></pre>',
			p('<strong>aa</strong> b<br>c')
		];
		// The editor adds an empty line after a list or code block once something changes.
		const withoutLastLine = (html: string) => html.replace(/<p><\/p>$/, '');
		const target = new Editor({ extensions });
		for (const from of versions) {
			for (const to of versions) {
				const replaced = new Editor({ extensions, content: from });
				replaceContent(replaced, to);
				target.commands.setContent(to);
				expect(withoutLastLine(replaced.getHTML()), `${from} to ${to}`).toBe(
					withoutLastLine(target.getHTML())
				);
				replaced.destroy();
			}
		}
		target.destroy();
	});
});
