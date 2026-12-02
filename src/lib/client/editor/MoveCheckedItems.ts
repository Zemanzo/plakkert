import { Extension } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { positionOf, uncheckedTarget, type ChecklistItem } from './TaskItemPosition';

const TASK_ITEM = 'taskItem';

export interface MoveCheckedItemsOptions {
	/** Read on every change, so it can be turned on and off while the editor is open. */
	enabled: () => boolean;
}

/**
 * Moves a checklist item to the bottom of its list when it's checked, and back to where it was
 * when it's unchecked. When that isn't known, e.g. as it was checked before items remembered it
 * (see TaskItemPosition.ts), it goes just below the items that aren't checked. Only the item that
 * was toggled moves, so a list that was ordered differently before isn't rearranged; undo puts it
 * back where it was.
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
					if (!transactions.some((tr) => tr.docChanged)) return null;
					// Undo and redo bring back how the list was, which is already where items belong.
					if (transactions.some(isHistoryTransaction)) return null;

					// One at a time: when more change at once, it wasn't someone ticking a box.
					const toggled = toggledItems(oldState.doc, newState.doc);
					if (toggled.length !== 1) return null;
					const tr = newState.tr;
					if (enabled()) moveItem(tr, toggled[0]);
					// Where it was doesn't matter anymore, so it doesn't move there some other time.
					else if (!newState.doc.nodeAt(toggled[0])!.attrs.checked) forgetPosition(tr, toggled[0]);
					return tr.docChanged ? tr : null;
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

function forgetPosition(tr: Transaction, pos: number) {
	if (tr.doc.nodeAt(pos)!.attrs.position !== null) tr.setNodeAttribute(pos, 'position', null);
}

function moveItem(tr: Transaction, pos: number) {
	const index = tr.doc.resolve(pos).index();
	const items = tr.doc.resolve(pos).parent.children.map((child) => child.attrs as ChecklistItem);

	// Checked: to the bottom. Unchecked: back to where it was.
	let target = items.length;
	if (items[index].checked) {
		tr.setNodeAttribute(pos, 'position', positionOf(items, index));
	} else {
		target = uncheckedTarget(items, index);
		forgetPosition(tr, pos);
	}
	// Moving it in front of itself or the item after it leaves it where it is.
	if (target === index || target === index + 1) return;

	// With the position it just got, which doesn't change any sizes.
	const $pos = tr.doc.resolve(pos);
	const list = $pos.parent;
	const item = list.child(index);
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
}
