import type { Editor } from '@tiptap/core';

/** What was typed as a link, e.g. "example.com", as a full one. */
export function toHref(typed: string) {
	const text = typed.trim();
	// A port isn't what comes after a scheme, as in "localhost:3000".
	if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return text;
	if (/^[^\s/@]+@[^\s/@]+$/.test(text)) return `mailto:${text}`;
	return `https://${text.replace(/^\/\//, '')}`;
}

/**
 * Links the selected text, or changes the link the caret is in. With neither, what was typed is
 * added as a link.
 *
 * @returns Whether it worked: not with e.g. a `javascript:` link, or in a code block.
 */
export function setLink(editor: Editor, typed: string) {
	const href = toHref(typed);
	if (!editor.can().setLink({ href })) return false;
	if (editor.state.selection.empty && !editor.isActive('link')) {
		return (
			editor
				.chain()
				.insertContent({
					type: 'text',
					text: typed.trim(),
					marks: [{ type: 'link', attrs: { href } }]
				})
				// What's typed after it isn't part of the link.
				.unsetMark('link')
				.run()
		);
	}
	return editor.chain().extendMarkRange('link').setLink({ href }).run();
}
