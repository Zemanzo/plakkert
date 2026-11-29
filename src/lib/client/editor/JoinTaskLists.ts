import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { canJoin } from '@tiptap/pm/transform';

const TASK_LIST = 'taskList';

/**
 * Checklists that end up right after one another, e.g. by deleting the line between them, become
 * one list. With anything in between they stay apart. Only edits do this: opening a note doesn't
 * change it.
 */
export const JoinTaskLists = Extension.create({
	name: 'joinTaskLists',

	addProseMirrorPlugins() {
		return [
			new Plugin({
				key: new PluginKey('joinTaskLists'),
				appendTransaction(transactions, _oldState, state) {
					if (!transactions.some((tr) => tr.docChanged)) return null;

					const joins: number[] = [];
					state.doc.descendants((node, pos, parent, index) => {
						if (node.type.name === TASK_LIST && parent?.maybeChild(index + 1)?.type === node.type) {
							joins.push(pos + node.nodeSize);
						}
					});
					if (!joins.length) return null;

					// Back to front, so each join leaves the positions before it as they were.
					const tr = state.tr;
					for (const pos of joins.reverse()) {
						if (canJoin(tr.doc, pos)) tr.join(pos);
					}
					return tr.docChanged ? tr : null;
				}
			})
		];
	}
});
