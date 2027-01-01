import type { Editor } from '@tiptap/core';
import type { Node as DocNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';
import { matchNodes } from './MergeDocs';
import { parseNoteHtml } from './NoteDoc';

/**
 * Changes what's in the editor to a version of the note from elsewhere, while it may be in use:
 * only the parts that differ are replaced, so the caret stays where it is in the rest. It isn't
 * reported as an update, and undoing doesn't undo it.
 */
export function replaceContent(editor: Editor, html: string) {
	const { state, view } = editor;
	const target = parseNoteHtml(html, state.schema);
	const tr = state.tr;
	replaceChildren(tr, state.doc, target, 0);
	if (!tr.docChanged) return;
	view.dispatch(tr.setMeta('addToHistory', false).setMeta('preventUpdate', true));
}

const childrenOf = (node: DocNode) => {
	const children: DocNode[] = [];
	node.forEach((child) => children.push(child));
	return children;
};

/** Replaces what differs between the nodes' content, which starts at `start`, back to front. */
function replaceChildren(tr: Transaction, from: DocNode, to: DocNode, start: number) {
	const before = childrenOf(from);
	const after = childrenOf(to);
	const match = matchNodes(before, after);
	const positions: number[] = [];
	let position = start;
	for (const node of before) {
		positions.push(position);
		position += node.nodeSize;
	}
	positions.push(position);

	let nextBefore = before.length;
	let nextAfter = after.length;
	for (let i = before.length - 1; i >= -1; i--) {
		const index = i === -1 ? -1 : match[i];
		if (i !== -1 && index === -1) continue;
		if (i + 1 < nextBefore || index + 1 < nextAfter) {
			tr.replaceWith(positions[i + 1], positions[nextBefore], after.slice(index + 1, nextAfter));
		}
		if (i === -1) break;
		replaceNode(tr, before[i], after[index], positions[i]);
		nextBefore = i;
		nextAfter = index;
	}
}

function replaceNode(tr: Transaction, from: DocNode, to: DocNode, position: number) {
	if (from.eq(to)) return;
	if (!from.sameMarkup(to)) {
		tr.replaceWith(position, position + from.nodeSize, to);
	} else if (from.isTextblock) {
		const start = from.content.findDiffStart(to.content);
		const end = from.content.findDiffEnd(to.content);
		if (start === null || !end) return;
		// The same text on both sides of what changed can overlap, as in "aa" becoming "a".
		const overlap = Math.max(0, start - Math.min(end.a, end.b));
		const offset = position + 1;
		tr.replaceWith(
			offset + start,
			offset + end.a + overlap,
			to.content.cut(start, end.b + overlap)
		);
	} else {
		replaceChildren(tr, from, to, position + 1);
	}
}
