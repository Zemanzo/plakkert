import { htmlToText } from '../search/Search';

/** Roughly what fits on a line of a closed note. */
const CHARACTERS_PER_LINE = 45;
/** The height of a line, and roughly the space after a paragraph or list item, in pixels. */
const LINE_HEIGHT = 24;
const BLOCK_SPACING = 12;
/** More than what fits in a closed note, so the room a tall one has is mostly used. */
const LONG_HEIGHT = 300;
/** There's more than enough to tell in this much of the HTML, also of very long notes. */
const MAX_HTML_LENGTH = 10_000;

/**
 * Whether a note has a lot of content, so it's shown taller. This is an estimate from its HTML,
 * as written by the editor, as measuring every note would be slow. If it's a bit off, there's
 * some empty space in the note, or it scrolls, as notes that are longer still do anyway.
 */
export function isLongNote(html: string) {
	const blocks = html
		.slice(0, MAX_HTML_LENGTH)
		.split(/<\/(?:p|h[1-6]|pre)>/)
		.map((block) =>
			block
				.split(block.includes('<pre') ? /<br[^>]*>|\n/ : /<br[^>]*>/)
				.map((line) => htmlToText(line).length)
		);
	// There's an empty line at the end of most notes, and nothing but closing tags after that.
	while (blocks.length > 0 && blocks.at(-1)!.every((length) => length === 0)) blocks.pop();

	let height = 0;
	for (const lines of blocks) {
		for (const length of lines) {
			height += Math.max(1, Math.ceil(length / CHARACTERS_PER_LINE)) * LINE_HEIGHT;
		}
		height += BLOCK_SPACING;
	}
	return height > LONG_HEIGHT;
}
