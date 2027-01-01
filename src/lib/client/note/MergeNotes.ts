import type { NoteData } from '../Database';
import { mergeNode, type Side } from '../editor/MergeDocs';
import { parseNoteHtml, writeNoteHtml } from '../editor/NoteDoc';

export interface MergedNote {
	/** `mine` or `theirs` itself, when that's what came out. */
	data: NoteData;
	/** The version of which some text was left out, to keep a copy of. Null when all of it is in. */
	leftOut: NoteData | null;
}

/**
 * Merges two versions of a note that were both made from the same earlier one, e.g. on two devices.
 * Where they clash, the preferred one is kept. A color both changed is just the preferred one's:
 * that's not worth a copy.
 *
 * @param base The version both were made from, or null when it isn't known. Then their texts can't
 *   be merged, only chosen from.
 */
export function mergeNoteData(
	base: NoteData | null,
	mine: NoteData,
	theirs: NoteData,
	prefer: Side
): MergedNote {
	const [preferred, other] = prefer === 'mine' ? [mine, theirs] : [theirs, mine];

	let content = preferred.content;
	let clashed = false;
	if (mine.content !== theirs.content) {
		if (!base) {
			clashed = true;
		} else if (mine.content === base.content) {
			content = theirs.content;
		} else if (theirs.content !== base.content) {
			const context = { prefer, clashed: false };
			const doc = mergeNode(
				parseNoteHtml(base.content),
				parseNoteHtml(mine.content),
				parseNoteHtml(theirs.content),
				context
			);
			content = writeNoteHtml(doc);
			clashed = context.clashed;
		} else {
			content = mine.content;
		}
	}
	const color =
		base && preferred.meta.color === base.meta.color ? other.meta.color : preferred.meta.color;

	const matching = [preferred, other].find(
		(data) => data.content === content && data.meta.color === color
	);
	return {
		data: matching ?? { content, meta: { ...preferred.meta, color } },
		leftOut: clashed ? other : null
	};
}
