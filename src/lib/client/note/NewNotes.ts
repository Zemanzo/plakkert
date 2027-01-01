import type { Note, NoteData, NoteKey } from '../Database';
import { encryptNote, encryptTags, getNoteKey } from '../serialization/Serialize';
import type { NoteTags } from '../tags/Tags';
import type { RuntimeUser } from '#lib/types.js';

/** Only the user's id and public key are needed to add notes. */
export type NoteOwner = Pick<RuntimeUser, 'id' | 'publicKeyUint8'>;

export interface NewNote {
	data: NoteData;
	/** Tags to give the note right away, e.g. the tag that is being viewed. */
	tags?: NoteTags;
	/** Defaults to now. Imported notes keep when they were written. */
	createdAt?: Date;
	/** Defaults to `createdAt`. */
	updatedAt?: Date;
	/** The message shown while the note is hidden. */
	hiddenMessage?: string;
}

/**
 * Makes new notes for the given user, to add to the database: each with a new note key, sealed for
 * the user, and encrypted with it.
 */
export function prepareNotes(user: NoteOwner, newNotes: NewNote[]) {
	const now = new Date();
	return Promise.all(
		newNotes.map(async ({ data, tags, createdAt = now, updatedAt = createdAt, hiddenMessage }) => {
			const { noteKey, encryptedKey } = await getNoteKey(user.publicKeyUint8);
			const { encryptedData } = await encryptNote(data, noteKey);
			const encryptedTags = tags && (await encryptTags(tags, noteKey, hiddenMessage));

			const note = {
				id: crypto.randomUUID(),
				ownerId: user.id,
				data: encryptedData,
				createdAt,
				updatedAt,
				dirty: 1,
				base: null
			} satisfies Note<Uint8Array>;
			const key = {
				id: crypto.randomUUID(),
				noteId: note.id,
				userId: user.id,
				encryptedKey,
				permission: 'edit',
				...(encryptedTags && { tags: encryptedTags, tagsUpdatedAt: now, tagsDirty: 1 })
			} satisfies NoteKey;
			return { note, key };
		})
	);
}
