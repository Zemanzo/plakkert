import { Extension } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';

const TASK_ITEM = 'taskItem';

export interface MoveCheckedItemsOptions {
	/** Read on every change, so it can be turned on and off while the editor is open. */
	enabled: () => boolean;
}

/**
 * Moves a checklist item to the bottom of its list when it's checked, and back up to just below
 * the items that aren't checked when it's unchecked. Only the item that was toggled moves, so a
 * list that was ordered differently before isn't rearranged; undo puts it back where it was.
 */
export const MoveCheckedItems = Extension.create<MoveCheckedItemsOptions>({
	name: 'moveCheckedItems',

	addOptions() {
		return { enabled: () => false };
	},

	addProseMirrorPlugins() {
		const { enabled } = this.options;
		return [
			new Plugin({
				key: new PluginKey('moveCheckedItems'),
				appendTransaction(transactions, oldState, newState) {
					if (!enabled() || !transactions.some((tr) => tr.docChanged)) return null;
					// Undo and redo bring back how the list was, which is already where items belong.
					if (transactions.some(isHistoryTransaction)) return null;

					// One at a time: when more change at once, it wasn't someone ticking a box.
					const toggled = toggledItems(oldState.doc, newState.doc);
					if (toggled.length !== 1) return null;
					return moveItem(newState.tr, toggled[0]);
				}
			})
		];
	}
});

/**
 * The positions of items whose checkbox was toggled: the same item in the same place, only checked
 * differently. Toggling doesn't change the document's size, so anything that does, like typing,
 * isn't a toggle.
 */
function toggledItems(oldDoc: Node, newDoc: Node) {
	if (oldDoc.content.size !== newDoc.content.size) return [];
	const toggled: number[] = [];
	oldDoc.descendants((node, pos) => {
		if (node.type.name !== TASK_ITEM) return;
		const now = newDoc.nodeAt(pos);
		if (
			now?.type === node.type &&
			now.attrs.checked !== node.attrs.checked &&
			now.content.eq(node.content)
		) {
			toggled.push(pos);
		}
	});
	return toggled;
}

function moveItem(tr: Transaction, pos: number) {
	const $pos = tr.doc.resolve(pos);
	const list = $pos.parent;
	const index = $pos.index();
	const item = list.child(index);

	// Checked: to the bottom. Unchecked: right after the last item that isn't checked.
	let target = list.childCount;
	if (!item.attrs.checked) {
		target = 0;
		list.forEach((child, _offset, i) => {
			if (i !== index && !child.attrs.checked) target = i + 1;
		});
	}
	// Moving it in front of itself or the item after it leaves it where it is.
	if (target === index || target === index + 1) return null;

	let insertAt = $pos.start();
	for (let i = 0; i < target; i++) insertAt += list.child(i).nodeSize;

	const selection = tr.selection;
	const hadCaret = selection.from > pos && selection.to < pos + item.nodeSize;

	tr.delete(pos, pos + item.nodeSize);
	const at = tr.mapping.map(insertAt);
	tr.insert(at, item);
	// Keep the caret where it was in the item, if it was in there.
	if (hadCaret) {
		tr.setSelection(TextSelection.near(tr.doc.resolve(at + (selection.from - pos))));
	}
	return tr;
}
