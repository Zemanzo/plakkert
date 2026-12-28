import type { Editor } from '@tiptap/core';
import type { NodeType, ResolvedPos } from '@tiptap/pm/model';

// Moving list items a level in or out, for keyboards without a Tab key.

const isItem = (type: NodeType) => type.name === 'listItem' || type.name === 'taskItem';

/** The innermost list that holds the whole selection, and which of its items are selected. */
function selectedItems($from: ResolvedPos, $to: ResolvedPos) {
	for (let depth = $from.sharedDepth($to.pos); depth > 0; depth--) {
		const list = $from.node(depth);
		if (!list.firstChild || !isItem(list.firstChild.type)) continue;
		const outer = $from.node(depth - 1).type;
		return {
			type: list.firstChild.type,
			/** The kind of item the list is nested in, if it is. */
			outerType: isItem(outer) ? outer : null,
			/** Where the text of each selected item starts. */
			starts: Array.from({ length: $to.index(depth) - $from.index(depth) + 1 }, (_, i) => {
				return $from.posAtIndex($from.index(depth) + i, depth) + 2;
			})
		};
	}
	return null;
}

function itemsOf(editor: Editor) {
	const { $from, $to } = editor.state.selection;
	return selectedItems($from, $to);
}

export const isInList = (editor: Editor) => !!itemsOf(editor);

/** Whether there's an item above the selected ones to nest them under. */
export function canIndent(editor: Editor) {
	const items = itemsOf(editor);
	return !!items && editor.can().sinkListItem(items.type);
}

/** Whether the selected items are nested. Others would stop being list items. */
export const canOutdent = (editor: Editor) => !!itemsOf(editor)?.outerType;

export function indentItems(editor: Editor) {
	const items = itemsOf(editor);
	if (items) editor.chain().focus().sinkListItem(items.type).run();
}

export function outdentItems(editor: Editor) {
	const items = itemsOf(editor);
	if (!items?.outerType) return;
	const { type, outerType, starts } = items;
	const chain = editor.chain().focus();
	if (type === outerType) {
		chain.liftListItem(type).run();
		return;
	}

	// Out of a list of another kind, e.g. a checklist in a bullet list, items only become text in
	// the item around them. Splitting that one makes them items of the outer list.
	chain
		.liftListItem(type)
		.command(({ tr }) => {
			for (const start of starts.toReversed()) {
				const pos = tr.mapping.map(start);
				tr.split(tr.doc.resolve(pos).before(), 1, [{ type: outerType }]);
			}
			return true;
		})
		.run();
}
