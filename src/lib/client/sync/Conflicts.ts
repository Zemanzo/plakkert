import { db, type Note, type NoteData } from '../Database';
import { toasts } from '../components/ToastStore.svelte';
import { getUnlockedSession } from '../auth/Session';
import { prepareNotes } from '../note/NewNotes';
import { decryptNoteUserData, publicKeyOf } from '../serialization/Serialize';
import {
	HIDDEN_TAG,
	POSITION_TAG,
	TRASHED_TAG,
	withoutTag,
	withTag,
	type NoteUserData
} from '../tags/Tags';

// When a note was changed in two places at once, both changes are kept: they're merged (see
// `../note/MergeNotes.ts`), and where they clash, the version that text was left out of becomes a
// note of its own, with this tag. The server can't merge, as it can't read notes: it only refuses
// changes to a version it doesn't have anymore, and the app does the rest.

export const CONFLICT_COPY_TAG = 'Conflict copy';

/** What to store along with a local change to a note: that it's to be sent, and what it changed. */
export function changedFields(
	stored: Note<Uint8Array>
): Pick<Note<Uint8Array>, 'dirty' | 'base' | 'sentAt'> {
	// It already had changes to send, which this one adds to.
	if (stored.dirty) return { dirty: 1, base: stored.base, sentAt: stored.sentAt };
	return { dirty: 1, base: { updatedAt: stored.updatedAt, data: stored.data }, sentAt: undefined };
}

/**
 * Makes a copy of a version of a note, to add to the database. It's the user's own, also when the
 * note is someone else's. It keeps the user's tags, so a hidden note's copy is hidden too, and apps
 * that may not see notes with some tag don't see the copy either.
 */
export async function conflictCopy(
	data: NoteData,
	userId: string,
	noteId: string,
	noteKey: Uint8Array
) {
	const session = getUnlockedSession();
	if (session?.userId !== userId) throw new Error('The account is locked');
	const publicKeyUint8 = await publicKeyOf(session.privateKey);
	const stored = await db.noteKeys.where({ noteId, userId }).first();
	let userData: NoteUserData = { tags: {}, hiddenMessage: '' };
	try {
		if (stored?.tags) userData = await decryptNoteUserData(stored.tags, noteKey);
	} catch (error) {
		// It can't be told whether the note is hidden, so its copy is.
		console.error(`Failed to decrypt the tags of note ${noteId}`, error);
		userData = { tags: withTag({}, HIDDEN_TAG), hiddenMessage: '' };
	}
	const { tags, hiddenMessage } = userData;
	const copyTags = withTag(
		withoutTag(withoutTag(tags, POSITION_TAG), TRASHED_TAG),
		CONFLICT_COPY_TAG
	);
	const [copy] = await prepareNotes({ id: userId, publicKeyUint8 }, [
		{ data, tags: copyTags, hiddenMessage }
	]);
	return copy;
}

/** Tells the user that a copy was made. Not which note's, as that could be a hidden one. */
export function tellAboutCopy() {
	toasts.show(
		`A note was changed in two places at once. What didn’t fit together is in a copy, tagged “${CONFLICT_COPY_TAG}”.`
	);
}
