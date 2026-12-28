import { shownNoteColor } from './NoteColors';

/** What the theme color was set for last, as another note may be opened before one is closed. */
let current: symbol | undefined;

/**
 * Gives the browser's theme color, which e.g. Android shows its status bar in, the color of the
 * open note.
 *
 * @returns Brings back the default from app.html, unless another note's color is shown by then.
 */
export function showThemeColor(noteColor: string) {
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	if (!meta) return;
	const shown = Symbol();
	current = shown;
	meta.dataset.default ??= meta.content;
	// The browser doesn't resolve CSS variables in it.
	meta.content = getComputedStyle(document.documentElement)
		.getPropertyValue(`--color-${shownNoteColor(noteColor)}`)
		.trim();
	return () => {
		if (current === shown) meta.content = meta.dataset.default!;
	};
}
