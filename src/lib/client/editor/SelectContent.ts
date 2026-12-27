import type { ChainedCommands, Editor } from '@tiptap/core';
import { AllSelection, TextSelection } from '@tiptap/pm/state';

/**
 * Starts formatting the selection, with the focus in the editor.
 *
 * Ctrl+A also selects the empty line there always is at the end of a note. Turning that into
 * e.g. a list item adds another line after it, so every time, the list would get an empty item,
 * and it could never be turned back into text. So that line isn't formatted along with the rest.
 */
export function formatSelection(editor: Editor): ChainedCommands {
	const chain = editor.chain().focus();
	const { doc, selection } = editor.state;
	if (!(selection instanceof AllSelection)) return chain;

	const last = doc.lastChild;
	const hasEmptyLine = doc.childCount > 1 && last?.isTextblock && last.content.size === 0;
	const to = doc.content.size - (hasEmptyLine ? last.nodeSize : 0);
	return chain.command(({ tr }) => {
		// From the start of the first text up to the end of the last.
		tr.setSelection(TextSelection.between(tr.doc.resolve(0), tr.doc.resolve(to)));
		return true;
	});
}
