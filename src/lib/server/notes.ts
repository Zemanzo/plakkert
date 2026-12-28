import { and, eq, gte, max, ne, or } from 'drizzle-orm';
import { canOpen, noteKeysAtGeneration, sealedNoteKeyInfo } from '#lib/keys.js';
import { db } from './db/index';
import { noteHistory, notes, noteVersions, user, userNotes, userSettings } from './db/schema';
import { keepPreviousVersion } from './history';

let lastStamp: number | undefined;

/**
 * The time to store as `changedAt` with a change, and to give clients as the
 * point to ask for changes from. It's the server's clock in milliseconds, but
 * never goes backward, even if the clock does, so no change can end up before
 * a point a client already has.
 */
export function changeStamp() {
	lastStamp ??= Math.max(
		db
			.select({ value: max(notes.changedAt) })
			.from(notes)
			.get()?.value ?? 0,
		db
			.select({ value: max(userNotes.changedAt) })
			.from(userNotes)
			.get()?.value ?? 0,
		db
			.select({ value: max(userSettings.changedAt) })
			.from(userSettings)
			.get()?.value ?? 0
	);
	lastStamp = Math.max(Date.now(), lastStamp);
	return lastStamp;
}

/** The ids of all notes the user has access to, including deleted ones. */
export function selectUserNoteIds(userId: string, executor: Pick<typeof db, 'select'> = db) {
	return executor
		.select({ id: userNotes.noteId })
		.from(userNotes)
		.where(eq(userNotes.userId, userId))
		.all()
		.map((row) => row.id);
}

/**
 * Selects the notes a user has access to, along with their encrypted note key.
 *
 * @param which One note, or the notes that changed at or after a `changeStamp`: their content,
 *   deletion, or the user's access or tags. Notes the user lost access to aren't listed; see
 *   `selectUserNoteIds`. All notes when left out.
 * @param executor The database, or a transaction to run the query in.
 */
export function selectUserNotes(
	userId: string,
	which?: string | { changedSince: number },
	executor: Pick<typeof db, 'select'> = db
) {
	return executor
		.select({
			id: notes.id,
			owner: notes.owner,
			ownerUsername: user.username,
			content: notes.content,
			noteKey: userNotes.noteKey,
			permissions: userNotes.permissions,
			tags: userNotes.tags,
			tagsUpdatedAt: userNotes.tagsUpdatedAt,
			createdAt: notes.createdAt,
			updatedAt: notes.updatedAt,
			deletedAt: notes.deletedAt,
			/** How often the note's key was rotated; writes must say they used the current key. */
			keyGeneration: notes.keyGeneration,
			/** Since when the owner keeps the note's history (see `historySince`), or null. */
			historySince: noteHistory.enabledAt
		})
		.from(userNotes)
		.innerJoin(notes, eq(userNotes.noteId, notes.id))
		.innerJoin(user, eq(notes.owner, user.id))
		.leftJoin(noteHistory, eq(notes.owner, noteHistory.userId))
		.where(
			and(
				eq(userNotes.userId, userId),
				typeof which === 'string'
					? eq(notes.id, which)
					: which &&
							or(
								gte(notes.changedAt, which.changedSince),
								gte(userNotes.changedAt, which.changedSince)
							)
			)
		);
}

export type UserNoteRow = Awaited<ReturnType<typeof selectUserNotes>>[number];

/** Converts a note row to JSON, with the encrypted content and tags base64 encoded. */
export function toNoteJson(row: UserNoteRow) {
	return {
		...row,
		content: row.content ? (row.content as Buffer).toString('base64') : null,
		tags: row.tags ? (row.tags as Buffer).toString('base64') : null
	};
}

/** Returns the note if it exists and is owned by the user, for managing who it's shared with. */
export async function findOwnedNote(noteId: string, userId: string) {
	const [note] = await db
		.select({ owner: notes.owner, deletedAt: notes.deletedAt })
		.from(notes)
		.where(eq(notes.id, noteId));
	return note && note.owner === userId ? note : null;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = Pick<typeof db, 'select'>;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A user's public keys, which what's sealed for them must open with. */
export interface UserKeys {
	publicKey: Uint8Array;
	/** For accounts from before X-Wing: the X25519 public key they had. */
	legacyPublicKey: Uint8Array | null;
}

const decode = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));

/** A user's public keys as stored, decoded. */
export const toUserKeys = (row: { publicKey: string; legacyPublicKey: string | null }) => ({
	publicKey: decode(row.publicKey),
	legacyPublicKey: row.legacyPublicKey ? decode(row.legacyPublicKey) : null
});

/** A user's public keys, or null if there's no such user. */
export function findUserKeys(executor: Executor, userId: string): UserKeys | null {
	const row = executor
		.select({ publicKey: user.publicKey, legacyPublicKey: user.legacyPublicKey })
		.from(user)
		.where(eq(user.id, userId))
		.get();
	return row ? toUserKeys(row) : null;
}

/** Why a sealed note key is refused: 400 when it isn't one, 409 when it's for other keys. */
export type NoteKeyProblem = { status: 400 | 409; message: string };

/**
 * Checks a note's key ring as sealed for a user, without opening it: that it is one, that the user
 * can open it, and that it has as many keys as the note at that key generation. Their key may
 * have changed, or the note's key been rotated, since the sealer looked: then it's a 409, to look
 * again.
 */
export function noteKeyProblem(
	noteKey: unknown,
	recipient: UserKeys,
	keyGeneration: number
): NoteKeyProblem | null {
	if (typeof noteKey !== 'string' || !BASE64.test(noteKey)) {
		return { status: 400, message: 'noteKey must be base64' };
	}
	const info = sealedNoteKeyInfo(decode(noteKey));
	if (!info) return { status: 400, message: 'noteKey isn’t a sealed note key' };
	if (!canOpen(info.kind, recipient.publicKey, recipient.legacyPublicKey)) {
		return { status: 409, message: 'noteKey is sealed for a key the user doesn’t have' };
	}
	if (info.keys !== noteKeysAtGeneration(keyGeneration)) {
		return { status: 409, message: 'The note’s key changed meanwhile' };
	}
	return null;
}

/** Whether a sealed note key was sealed with X25519 alone, which a quantum computer could break. */
export const isSealedWithX25519 = (noteKey: string) =>
	sealedNoteKeyInfo(decode(noteKey))?.kind === 'x25519';

/**
 * Notes that a note's key may have been sealed with X25519, so its owner rotates it. Run it when
 * storing a sealed key, in the same transaction.
 */
export function markKeyExposedIfX25519(
	executor: Pick<typeof db, 'update'>,
	noteId: string,
	noteKey: string
) {
	if (!isSealedWithX25519(noteKey)) return;
	executor.update(notes).set({ keyExposed: true }).where(eq(notes.id, noteId)).run();
}

/**
 * Whether a write used the note's current key: it says which key generation it used, which
 * clients from before key rotation don't, so then it must be the first.
 */
export const usesCurrentKey = (keyGeneration: unknown, current: number) =>
	(keyGeneration ?? 0) === current;

/** The outcome of a write, as an HTTP status, with the stored note where the client needs it. */
export type WriteResult =
	| { status: 200; body: Record<string, unknown> }
	| {
			status: 409 | 410;
			note: UserNoteRow;
			/** Whether others have the note too, when a change to its content was refused. */
			shared?: boolean;
	  }
	| { status: 400 | 403 | 404 | 413; message: string }
	| { status: 426; message: string; code: 'KEY_GENERATION_REQUIRED' };

/**
 * The refusal of a write that doesn't say which key generation it used, to a note whose key was
 * rotated: from an app from before key rotation, e.g. one whose update hasn't loaded yet. It can't
 * open the rotated key ring, so a 409 with the stored note would only have it send its change
 * again and again; this is an error it shows, until it has updated.
 */
function keyGenerationRequired(
	keyGeneration: unknown,
	current: number
): Extract<WriteResult, { status: 426 }> | null {
	if (keyGeneration !== undefined || current === 0) return null;
	return {
		status: 426,
		message: 'This note’s encryption was upgraded. Reload the app to update it, then try again.',
		code: 'KEY_GENERATION_REQUIRED'
	};
}

/** Tags are a short encrypted list, so anything much bigger is a mistake or abuse. */
const MAX_TAGS_BYTES = 64 * 1024;

/** How far ahead of the server's clock a client's may be. */
export const MAX_CLOCK_AHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * Checks a time from a client, in milliseconds. Changes win when they're newer, so a time far
 * ahead would make a note's text unchangeable, also for its owner when someone it's shared with
 * sets it. Some leeway is left for clocks that are ahead.
 */
export function isClientTime(value: unknown, now = Date.now()): value is number {
	return (
		Number.isSafeInteger(value) &&
		(value as number) >= 0 &&
		(value as number) <= now + MAX_CLOCK_AHEAD_MS
	);
}

/** The refusal of a change to a note's content, with what the client needs to merge it. */
function conflict(executor: Executor, note: UserNoteRow): WriteResult {
	const other = executor
		.select({ id: userNotes.id })
		.from(userNotes)
		.where(and(eq(userNotes.noteId, note.id), ne(userNotes.userId, note.owner)))
		.limit(1)
		.get();
	return { status: 409, note, shared: other !== undefined };
}

/**
 * Creates or updates a note. Updates follow last-write-wins on `updatedAt`: an
 * update that is not newer than the stored note is rejected with 409, along
 * with the stored note so the client can take it instead. Run it in a
 * transaction, so the checks and the write can't interleave with another
 * request for the same note (better-sqlite3 transactions are synchronous).
 *
 * With `baseUpdatedAt`, the version the change was made to (null when the note is new), it's also
 * rejected with 409 when the note has changed since, so the client can merge the two and send that.
 * Apps from before that don't send it, and then only the times are compared.
 *
 * If the owner keeps history, the note as it was stored is kept as a version when a session of
 * editing starts, or always with `keepPrevious: 'always'`. See `keepPreviousVersion`.
 */
export function writeNote(
	tx: Transaction,
	userId: string,
	noteId: string,
	{ content, noteKey, createdAt, updatedAt, baseUpdatedAt, keyGeneration }: Record<string, unknown>,
	{ keepPrevious = 'auto' }: { keepPrevious?: 'auto' | 'always' } = {}
): WriteResult {
	if (typeof content !== 'string') return { status: 400, message: 'content is required' };
	if (!isClientTime(updatedAt)) return { status: 400, message: 'updatedAt is required' };
	if (keyGeneration !== undefined && !Number.isSafeInteger(keyGeneration)) {
		return { status: 400, message: 'keyGeneration must be a whole number' };
	}
	if (baseUpdatedAt != null && !Number.isSafeInteger(baseUpdatedAt)) {
		return { status: 400, message: 'baseUpdatedAt must be a time, or null' };
	}
	const updatedAtDate = new Date(updatedAt);
	const contentBuffer = Buffer.from(content, 'base64');

	const [userNote] = selectUserNotes(userId, noteId, tx).all();

	if (!userNote) {
		const existing = tx.select({ id: notes.id }).from(notes).where(eq(notes.id, noteId)).get();
		if (existing) return { status: 404, message: 'Not found' };
		if (typeof noteKey !== 'string') {
			return { status: 400, message: 'noteKey is required when creating a note' };
		}
		if (!isClientTime(createdAt)) return { status: 400, message: 'createdAt is required' };
		if (!usesCurrentKey(keyGeneration, 0)) {
			return { status: 400, message: 'A new note’s key hasn’t been rotated' };
		}
		const owner = findUserKeys(tx, userId);
		if (!owner) return { status: 404, message: 'Not found' };
		const problem = noteKeyProblem(noteKey, owner, 0);
		if (problem) return { status: 400, message: problem.message };

		const created = tx
			.insert(notes)
			.values({
				id: noteId,
				owner: userId,
				content: contentBuffer,
				createdAt: new Date(createdAt),
				updatedAt: updatedAtDate,
				changedAt: changeStamp(),
				keyExposed: isSealedWithX25519(noteKey)
			})
			.returning({ id: notes.id, updatedAt: notes.updatedAt })
			.get();
		tx.insert(userNotes)
			.values({ userId, noteId, noteKey, permissions: 'edit', changedAt: changeStamp() })
			.run();
		return { status: 200, body: created };
	}

	if (userNote.deletedAt) return { status: 410, note: userNote };
	if (userNote.permissions !== 'edit') return { status: 403, message: 'Forbidden' };
	const outdated = keyGenerationRequired(keyGeneration, userNote.keyGeneration);
	if (outdated) return outdated;
	// Encrypted with a key from before the note's key was rotated: the client takes the note's
	// current key from the stored note, and sends its change again, encrypted with that.
	if (!usesCurrentKey(keyGeneration, userNote.keyGeneration)) {
		return conflict(tx, userNote);
	}
	const storedAt = userNote.updatedAt.getTime();
	if (updatedAt === storedAt && contentBuffer.equals(userNote.content as Buffer)) {
		// Sent again, as the client didn't get the response the first time.
		return { status: 200, body: { id: noteId, updatedAt: userNote.updatedAt } };
	}
	if (updatedAt <= storedAt) return conflict(tx, userNote);
	if (baseUpdatedAt !== undefined && baseUpdatedAt !== storedAt) return conflict(tx, userNote);

	keepPreviousVersion(tx, userNote, updatedAtDate, keepPrevious);
	const updated = tx
		.update(notes)
		.set({ content: contentBuffer, updatedAt: updatedAtDate, changedAt: changeStamp() })
		.where(eq(notes.id, noteId))
		.returning({ id: notes.id, updatedAt: notes.updatedAt })
		.get();
	return { status: 200, body: updated };
}

/**
 * Replaces the user's tags for a note. Tags are per user, so anyone with
 * access to the note can change their own, including view-only users. Like
 * note content, they follow last-write-wins on `updatedAt`: an update that is
 * not newer than the stored tags is rejected with 409, along with the stored
 * note so the client can take its tags instead. Run it in a transaction.
 */
export function writeTags(
	tx: Transaction,
	userId: string,
	noteId: string,
	{ tags, updatedAt, keyGeneration }: Record<string, unknown>
): WriteResult {
	if (typeof tags !== 'string') return { status: 400, message: 'tags is required' };
	if (!isClientTime(updatedAt)) return { status: 400, message: 'updatedAt is required' };
	if (keyGeneration !== undefined && !Number.isSafeInteger(keyGeneration)) {
		return { status: 400, message: 'keyGeneration must be a whole number' };
	}
	const tagsBuffer = Buffer.from(tags, 'base64');
	if (tagsBuffer.length > MAX_TAGS_BYTES) return { status: 413, message: 'Too many tags' };
	const updatedAtDate = new Date(updatedAt);

	const [userNote] = selectUserNotes(userId, noteId, tx).all();

	if (!userNote) return { status: 404, message: 'Not found' };
	if (userNote.deletedAt) return { status: 410, note: userNote };
	const outdated = keyGenerationRequired(keyGeneration, userNote.keyGeneration);
	if (outdated) return outdated;
	if (!usesCurrentKey(keyGeneration, userNote.keyGeneration)) {
		return { status: 409, note: userNote };
	}
	if (userNote.tagsUpdatedAt && updatedAtDate <= userNote.tagsUpdatedAt) {
		return { status: 409, note: userNote };
	}

	tx.update(userNotes)
		.set({
			tags: tagsBuffer,
			tagsUpdatedAt: updatedAtDate,
			// Checked above to be the note's current one.
			tagsKeyGeneration: userNote.keyGeneration,
			changedAt: changeStamp()
		})
		.where(and(eq(userNotes.noteId, noteId), eq(userNotes.userId, userId)))
		.run();
	return { status: 200, body: { id: noteId, tagsUpdatedAt: updatedAtDate } };
}

/** The JSON a single write responds with: what was stored, or the note that won, or an error. */
export function writeResultJson(result: WriteResult) {
	if (result.status === 200) return result.body;
	if ('note' in result) return { ...toNoteJson(result.note), shared: result.shared };
	if ('code' in result) return { message: result.message, code: result.code };
	return { message: result.message };
}

export type SharePermission = 'view' | 'edit';

/**
 * Shares a note with a user, or changes their permission. Check first that the note is the
 * sharer's own, and not deleted. The note's key ring must already be sealed to the recipient's
 * public key, so the server never sees it: it's checked to be sealed for a key they have, with
 * the note's current keys. Run it in a transaction.
 *
 * @returns Why the key was refused, or null when it's shared.
 */
export function upsertShare(
	tx: Transaction,
	noteId: string,
	recipientId: string,
	noteKey: string,
	permissions: SharePermission
): NoteKeyProblem | null {
	const note = tx
		.select({ keyGeneration: notes.keyGeneration })
		.from(notes)
		.where(eq(notes.id, noteId))
		.get();
	const recipient = findUserKeys(tx, recipientId);
	if (!note || !recipient) return { status: 400, message: 'There’s no such note or user' };
	const problem = noteKeyProblem(noteKey, recipient, note.keyGeneration);
	if (problem) return problem;

	tx.insert(userNotes)
		.values({ userId: recipientId, noteId, noteKey, permissions, changedAt: changeStamp() })
		.onConflictDoUpdate({
			target: [userNotes.userId, userNotes.noteId],
			set: { noteKey, permissions, changedAt: changeStamp() }
		})
		.run();
	// Sealed for someone who hasn't upgraded to X-Wing yet: the note's key is rotated once they
	// have.
	markKeyExposedIfX25519(tx, noteId, noteKey);
	return null;
}

/** Takes a user's access to a note away. Check first that the caller may. */
export function removeShare(executor: Pick<typeof db, 'delete'>, noteId: string, userId: string) {
	return (
		executor
			.delete(userNotes)
			.where(and(eq(userNotes.noteId, noteId), eq(userNotes.userId, userId)))
			.run().changes > 0
	);
}

/** Who a note is shared with, besides its owner, by name. */
export function listShares(
	noteId: string,
	ownerId: string,
	executor: Pick<typeof db, 'select'> = db
) {
	return executor
		.select({
			userId: userNotes.userId,
			username: user.username,
			permissions: userNotes.permissions
		})
		.from(userNotes)
		.innerJoin(user, eq(userNotes.userId, user.id))
		.where(and(eq(userNotes.noteId, noteId), ne(userNotes.userId, ownerId)))
		.orderBy(user.username)
		.all();
}

/**
 * Deletes a note the user owns, leaving a tombstone so the deletion syncs.
 * Deleting twice is fine, e.g. when a client retries after losing the
 * response. Run it in a transaction.
 */
export function deleteNote(
	tx: Transaction,
	userId: string,
	noteId: string
): { status: 204 | 403 | 404 } {
	const note = tx
		.select({ owner: notes.owner, deletedAt: notes.deletedAt })
		.from(notes)
		.where(eq(notes.id, noteId))
		.get();
	if (!note) return { status: 404 };
	if (note.owner !== userId) return { status: 403 };
	if (note.deletedAt) return { status: 204 };

	const now = new Date();
	const changedAt = changeStamp();
	tx.update(notes)
		.set({ content: null, deletedAt: now, updatedAt: now, changedAt })
		.where(eq(notes.id, noteId))
		.run();
	// Everyone's tags are encrypted with the note key too, so they go along with the content.
	tx.update(userNotes)
		.set({ tags: null, tagsUpdatedAt: null, changedAt })
		.where(eq(userNotes.noteId, noteId))
		.run();
	// And so is its history.
	tx.delete(noteVersions).where(eq(noteVersions.noteId, noteId)).run();
	return { status: 204 };
}
