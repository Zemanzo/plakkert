import type { Editor } from '@tiptap/core';
import { untrack } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';

/**
 * Lets e.g. buttons show the state of the editor.
 *
 * @returns A function that returns the editor. What calls it runs again whenever the note or the
 * selection changes.
 */
export function watchEditor(editor: Editor | undefined) {
	const subscribe = createSubscriber((update) => {
		// Like focus changes, these can come in the middle of an update (see RichTextComposer).
		const onTransaction = () => untrack(update);
		editor?.on('transaction', onTransaction);
		return () => editor?.off('transaction', onTransaction);
	});
	return () => {
		subscribe();
		return editor?.isDestroyed ? undefined : editor;
	};
}
