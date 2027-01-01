import { db, type NoteData, type Note as NoteType } from '../Database';
import { decryptNoteData, encryptNote } from '../serialization/Serialize';
import { changedFields, conflictCopy, tellAboutCopy } from '../sync/Conflicts';
import { syncEngine } from '../sync/Sync.svelte';
import { forgetHistory, historyTables, keepVersion } from '../history/LocalHistory';
import type { NoteTags } from '../tags/Tags';
import { DEFAULT_NOTE_COLOR } from './NoteColors';
import { mergeNoteData } from './MergeNotes';
import { prepareNotes, type NewNote, type NoteOwner } from './NewNotes';

export type { NewNote } from './NewNotes';

// Notes are only written to IndexedDB here, and marked dirty. The sync engine sends them to the
// server in the background, so all of this also works offline.

/**
 * Adds notes for the given user, all in one transaction. Generates a new note
 * key for each, encrypts the notes, and stores both the notes and the
 * encrypted keys in the database.
 *
 * @returns The IDs of the new notes, in the same order.
 */
export async function createNotes(user: NoteOwner, newNotes: NewNote[]) {
	const records = await prepareNotes(user, newNotes);
	await db.transaction('rw', [db.notes, db.noteKeys], async () => {
		await db.notes.bulkAdd(records.map(({ note }) => note));
		await db.noteKeys.bulkAdd(records.map(({ key }) => key));
	});
	syncEngine.requestSync();

	return records.map(({ note }) => note.id);
}

/**
 * Adds a new note for the given user, empty unless given `content`.
 *
 * @param tags Tags to give the note right away, e.g. the tag that is being viewed.
 * @returns The ID of the new note.
 */
export const createNote = async (
	user: NoteOwner,
	tags?: NoteTags,
	content = '',
	meta: NoteData['meta'] = { color: DEFAULT_NOTE_COLOR }
) => {
	const [id] = await createNotes(user, [{ data: { content, meta }, tags }]);
	return id;
};

/** What the editor shows, and the version of the note it comes from. */
export interface ShownVersion {
	/** Null when it's no version as stored, so it always has to be compared. */
	updatedAt: number | null;
	data: NoteData;
}

export interface SavedNote {
	/** `newData` itself, or merged with changes that were made elsewhere. */
	data: NoteData;
	updatedAt: number;
}

/**
 * Updates the content of an existing note. Encrypts the new content using the
 * provided decrypted note key and updates the note in the database.
 *
 * If the note changed since the version the new content was made from, e.g. as a change from
 * another device came in, the two are merged. Where they clash, one is kept in a copy.
 *
 * With `userId`, the note as it was is kept in the user's history when a session of editing
 * starts, or always with `keepPrevious: 'always'`, if they keep history. See `keepVersion`.
 *
 * @param from The version the new content was made from.
 * @returns What was saved, or null when the note is gone.
 */
export const updateNoteData = async (
	noteId: string,
	newData: NoteData,
	decryptedNoteKey: Uint8Array,
	{
		from,
		userId,
		keepPrevious = 'auto'
	}: { from: ShownVersion; userId: string; keepPrevious?: 'auto' | 'always' }
): Promise<SavedNote | null> => {
	let data = newData;
	let copy: Awaited<ReturnType<typeof conflictCopy>> | null = null;
	let replaced = from.updatedAt;
	// Nothing can be awaited in a transaction but the database, so the note may change while it's
	// being merged and encrypted: then again. Mostly it hasn't changed, and is stored right away.
	for (;;) {
		if (replaced !== null) {
			const { encryptedData } = await encryptNote(data, decryptedNoteKey);
			const expected = replaced;
			// Always after the version it replaces, also when that was made by a clock that's ahead.
			const updatedAt = new Date(Math.max(Date.now(), expected + 1));
			const saved = await db.transaction('rw', [...historyTables, db.noteKeys], async () => {
				const current = await db.notes.get(noteId);
				if (!current || current.deletedAt) return false;
				if (current.updatedAt.getTime() !== expected) return false;
				await keepVersion(current, userId, updatedAt, data === newData ? keepPrevious : 'always');
				await db.notes.update(noteId, {
					data: encryptedData,
					updatedAt,
					...changedFields(current)
				});
				if (copy) {
					await db.notes.add(copy.note);
					await db.noteKeys.add(copy.key);
				}
				return true;
			});
			if (saved) {
				syncEngine.requestSync();
				if (copy) tellAboutCopy();
				return { data, updatedAt: updatedAt.getTime() };
			}
		}

		const stored = await db.notes.get(noteId);
		if (!stored || stored.deletedAt) return null;
		replaced = stored.updatedAt.getTime();
		const theirs = await decryptNoteData(stored.data, decryptedNoteKey);
		// Text of someone else's isn't taken out of their note.
		const prefer = stored.ownerId === userId ? 'mine' : 'theirs';
		const merged = mergeNoteData(from.data, newData, theirs, prefer);
		data = merged.data;
		copy = merged.leftOut
			? await conflictCopy(merged.leftOut, userId, noteId, decryptedNoteKey)
			: null;
	}
};

/**
 * Changes the color of several notes at once, all in one transaction: every
 * write updates the notes that are shown, which would take long for hundreds
 * of notes one by one. A note that changed in the meantime, e.g. by sync, is
 * left out.
 *
 * @returns How many notes were changed.
 */
export async function updateNotesColor(
	entries: { note: NoteType; noteKey: Uint8Array }[],
	color: string,
	userId?: string
) {
	const now = Date.now();
	const changes = await Promise.all(
		entries
			.filter(({ note }) => note.data.meta.color !== color)
			.map(async ({ note, noteKey }) => {
				const data = { ...note.data, meta: { ...note.data.meta, color } };
				return { note, encryptedData: (await encryptNote(data, noteKey)).encryptedData };
			})
	);
	let changed = 0;
	await db.transaction('rw', historyTables, async () => {
		for (const { note, encryptedData } of changes) {
			const current = await db.notes.get(note.id);
			if (current?.updatedAt.getTime() !== note.updatedAt.getTime()) continue;
			const updatedAt = new Date(Math.max(now, current.updatedAt.getTime() + 1));
			if (userId) await keepVersion(current, userId, updatedAt);
			await db.notes.update(note.id, {
				data: encryptedData,
				updatedAt,
				...changedFields(current)
			});
			changed++;
		}
	});
	syncEngine.requestSync();
	return changed;
}

/** Deletes notes the user owns, all in one transaction. They're deleted on the server on sync. */
export const deleteNotes = async (noteIds: string[]) => {
	const deletedAt = new Date();
	await db.transaction('rw', [db.notes, db.noteKeys, db.noteVersions], async () => {
		await db.noteKeys.where('noteId').anyOf(noteIds).delete();
		await forgetHistory(noteIds);
		for (const noteId of noteIds) {
			await db.notes.update(noteId, {
				data: new Uint8Array(),
				deletedAt,
				updatedAt: deletedAt,
				dirty: 1
			});
		}
	});
	syncEngine.requestSync();
};

export const deleteNote = (noteId: string) => deleteNotes([noteId]);
