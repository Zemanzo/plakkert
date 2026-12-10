import { and, eq, gt, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { noteKeysAtGeneration, publicKeyKind, sealedNoteKeyInfo } from '#lib/keys.js';
import { db } from './db/index';
import { notes, noteVersions, oauthGrants, user, userNotes } from './db/schema';
import {
	changeStamp,
	findUserKeys,
	isClientTime,
	isSealedWithX25519,
	noteKeyProblem,
	toUserKeys
} from './notes';

// Keeping users' keys and note keys safe from quantum computers. See `#lib/keys.js` and
// docs/encryption.md. Everything is encrypted and sealed in the browser; the server checks that
// what it's sent fits, and stores it in one transaction, so nothing ends up half changed.
//
// - An account from before X-Wing gets an X-Wing key pair when the user next logs in (see
//   `keyUpgrade.ts`). It keeps its X25519 private key, so the note keys still sealed to the old
//   public key can be opened, and sealed again, a batch at a time (`resealNoteKeys`).
// - A note's key that may have been sealed with X25519 (`notes.keyExposed`) is rotated by its
//   owner's app, once everyone who has the note has an X-Wing key pair (`rotateNoteKey`). The
//   note's history is encrypted again afterward, a batch at a time (`reencryptVersions`), as it
//   can be too big for one request. Other people's tags are theirs to encrypt again, as only they
//   should read them; until then they can still decrypt them with the earlier key in the ring.
//   The ring keeps only the last few keys, so a rotation that would drop a key that someone's tags
//   or the note's history still need waits until they're encrypted again (`keyStillNeeded`).

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Problem = { problem: string };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const decode = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));
const isBase64 = (value: unknown, maxLength: number): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= maxLength && BASE64.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** An X-Wing public key in base64 is about 1.6 KB. */
const MAX_PUBLIC_KEY_LENGTH = 2048;
/** A sealed key ring of the most keys there can be is under 2 KB in base64. */
const MAX_NOTE_KEY_LENGTH = 4096;
/** So one request can't keep the database busy for long. */
const MAX_BATCH = 200;
/** How much of the work to do `keyUpkeep` lists at once. The app asks again when it's done. */
const UPKEEP_RESEAL_LIMIT = 200;
const UPKEEP_NOTES_LIMIT = 20;

// --- Upgrading an account's key pair ---

/** Whether a value is a public key of either kind, in base64. */
export const isPublicKeyField = (value: unknown): value is string =>
	isBase64(value, MAX_PUBLIC_KEY_LENGTH) && publicKeyKind(decode(value)) !== null;

/**
 * Whether the account's public key is still the given one. What a device encrypts or wraps its
 * private key for (a new password, a recovery key, an MCP grant) is only taken if it is: a device
 * that still has the private key from before another device upgraded the account would otherwise
 * replace what holds the current private key with what holds its old one.
 */
export function hasPublicKey(
	executor: Pick<typeof db, 'select'>,
	userId: string,
	publicKey: string
) {
	const row = executor
		.select({ publicKey: user.publicKey })
		.from(user)
		.where(eq(user.id, userId))
		.get();
	return row?.publicKey === publicKey;
}

/** The refusal when the account's keys aren't the ones the request was made for. */
export const KEYS_CHANGED = {
	status: 409,
	body: { message: 'The account’s keys were upgraded meanwhile', code: 'KEYS_CHANGED' }
} as const;

/** An account's new X-Wing public key, and the X25519 one it replaces. */
export interface KeyPairUpgrade {
	publicKey: string;
	legacyPublicKey: string;
}

/** Checks a new X-Wing public key and the X25519 one it replaces, or says what's wrong. */
export function parseKeyPairUpgrade(body: unknown): KeyPairUpgrade | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { publicKey, legacyPublicKey } = body;
	if (!isBase64(publicKey, MAX_PUBLIC_KEY_LENGTH) || publicKeyKind(decode(publicKey)) !== 'xwing') {
		return { problem: 'publicKey must be an X-Wing public key' };
	}
	if (
		!isBase64(legacyPublicKey, MAX_PUBLIC_KEY_LENGTH) ||
		publicKeyKind(decode(legacyPublicKey)) !== 'x25519'
	) {
		return { problem: 'legacyPublicKey must be an X25519 public key' };
	}
	return { publicKey, legacyPublicKey };
}

/**
 * Replaces an account's X25519 public key with its new X-Wing one, if it still has that X25519
 * key: another device may have upgraded it meanwhile. Its MCP grants go, as they hold the old
 * private key, which can't open what's sealed to the new one: apps have to be connected again.
 * The caller replaces the encrypted private key in the same transaction.
 *
 * @returns How many MCP apps were disconnected, or null if it wasn't upgraded.
 */
export function applyKeyPairUpgrade(
	tx: Transaction,
	userId: string,
	upgrade: KeyPairUpgrade
): number | null {
	const updated = tx
		.update(user)
		.set({ publicKey: upgrade.publicKey, legacyPublicKey: upgrade.legacyPublicKey })
		.where(and(eq(user.id, userId), eq(user.publicKey, upgrade.legacyPublicKey)))
		.run();
	if (updated.changes !== 1) return null;
	return tx.delete(oauthGrants).where(eq(oauthGrants.userId, userId)).run().changes;
}

/**
 * What's wrong with a sign-up's keys, if anything. The app makes X-Wing key pairs, with an X25519
 * public key too for an account made from a backup of an account from before X-Wing. X25519 key
 * pairs alone, from an app from before X-Wing that hasn't updated yet, are upgraded when the user
 * logs in with the current app.
 */
export function signUpKeysProblem(body: unknown): string | null {
	if (!isObject(body)) return 'Expected an object';
	const { publicKey, legacyPublicKey } = body;
	const kind = isBase64(publicKey, MAX_PUBLIC_KEY_LENGTH) ? publicKeyKind(decode(publicKey)) : null;
	if (!kind) return 'publicKey must be a public key';
	if (legacyPublicKey === undefined || legacyPublicKey === null) return null;
	if (
		kind !== 'xwing' ||
		!isBase64(legacyPublicKey, MAX_PUBLIC_KEY_LENGTH) ||
		publicKeyKind(decode(legacyPublicKey)) !== 'x25519'
	) {
		return 'legacyPublicKey must be an X25519 public key, along with an X-Wing one';
	}
	return null;
}

// --- What's left to do ---

/** A note key of the user's that's still sealed with X25519, to seal again with X-Wing. */
export interface ResealItem {
	noteId: string;
	noteKey: string;
}

/** A note of the user's whose key should be rotated, and who to seal the new key ring for. */
export interface RotationItem {
	noteId: string;
	keyGeneration: number;
	/** Everyone who has the note, its owner included, with their X-Wing public key. */
	members: { userId: string; publicKey: string }[];
}

/** What the user's app still has to do to keep their notes safe from quantum computers. */
export interface KeyUpkeep {
	reseal: ResealItem[];
	/** Notes whose key to rotate: only those that everyone who has them can be sealed for. */
	rotate: RotationItem[];
	/** Notes with history from before their key was rotated, to encrypt again. */
	versions: string[];
	/**
	 * Notes whose key should be rotated, but someone who has them hasn't upgraded yet, or their
	 * tags or the note's history still need the key that rotating would drop (see `keyStillNeeded`).
	 */
	waiting: number;
}

const NOTHING_TO_DO: KeyUpkeep = { reseal: [], rotate: [], versions: [], waiting: 0 };

/**
 * Lists what the user's app still has to do, a part at a time. Nothing until the user has an
 * X-Wing key pair, as there's nothing safe to seal with before.
 */
export function keyUpkeep(userId: string): KeyUpkeep {
	return db.transaction((tx) => {
		const own = findUserKeys(tx, userId);
		if (!own || publicKeyKind(own.publicKey) !== 'xwing') return NOTHING_TO_DO;

		const reseal = tx
			.select({ noteId: userNotes.noteId, noteKey: userNotes.noteKey })
			.from(userNotes)
			.where(eq(userNotes.userId, userId))
			.all()
			.filter((row) => isSealedWithX25519(row.noteKey))
			.slice(0, UPKEEP_RESEAL_LIMIT);

		const exposed = tx
			.select({ id: notes.id, keyGeneration: notes.keyGeneration })
			.from(notes)
			.where(and(eq(notes.owner, userId), eq(notes.keyExposed, true), isNull(notes.deletedAt)))
			.all();
		const membersOf = Map.groupBy(
			exposed.length === 0
				? []
				: tx
						.select({ noteId: userNotes.noteId, userId: user.id, publicKey: user.publicKey })
						.from(userNotes)
						.innerJoin(user, eq(user.id, userNotes.userId))
						.where(
							inArray(
								userNotes.noteId,
								exposed.map((note) => note.id)
							)
						)
						.all(),
			(row) => row.noteId
		);
		const rotate: RotationItem[] = [];
		let waiting = 0;
		for (const note of exposed) {
			const members = (membersOf.get(note.id) ?? []).map(({ userId, publicKey }) => ({
				userId,
				publicKey
			}));
			if (
				members.every((member) => publicKeyKind(decode(member.publicKey)) === 'xwing') &&
				!keyStillNeeded(tx, note.id, userId, note.keyGeneration + 1)
			) {
				if (rotate.length < UPKEEP_NOTES_LIMIT) {
					rotate.push({ noteId: note.id, keyGeneration: note.keyGeneration, members });
				}
			} else {
				waiting++;
			}
		}

		const versions = tx
			.selectDistinct({ noteId: noteVersions.noteId })
			.from(noteVersions)
			.innerJoin(notes, eq(notes.id, noteVersions.noteId))
			.where(
				and(
					eq(notes.owner, userId),
					isNull(notes.deletedAt),
					lt(noteVersions.keyGeneration, notes.keyGeneration)
				)
			)
			.limit(UPKEEP_NOTES_LIMIT)
			.all()
			.map((row) => row.noteId);

		return { reseal, rotate, versions, waiting };
	});
}

// --- Sealing note keys again ---

export interface Reseal {
	noteId: string;
	/** The sealed key ring as it was, so one that changed meanwhile isn't replaced. */
	from: string;
	noteKey: string;
}

/** Checks a batch of note keys sealed again, or says what's wrong. */
export function parseReseals(body: unknown): Reseal[] | Problem {
	const items = isObject(body) ? body.noteKeys : undefined;
	if (!Array.isArray(items)) return { problem: 'noteKeys is required' };
	if (items.length > MAX_BATCH) return { problem: `At most ${MAX_BATCH} note keys at once` };
	const reseals: Reseal[] = [];
	for (const item of items) {
		if (
			!isObject(item) ||
			typeof item.noteId !== 'string' ||
			!isBase64(item.from, MAX_NOTE_KEY_LENGTH) ||
			!isBase64(item.noteKey, MAX_NOTE_KEY_LENGTH)
		) {
			return { problem: 'Every item needs a noteId, and from and noteKey in base64' };
		}
		reseals.push({ noteId: item.noteId, from: item.from, noteKey: item.noteKey });
	}
	return reseals;
}

/**
 * Replaces the user's sealed note keys with the same key rings sealed with X-Wing. Each only if
 * it's still what the app sealed again, as the note's owner may have shared it again meanwhile,
 * and only with as many keys. The user's devices take them on their next sync.
 *
 * @returns How many were replaced.
 */
export function resealNoteKeys(userId: string, reseals: Reseal[]): number {
	return db.transaction((tx) => {
		const own = findUserKeys(tx, userId);
		if (!own || publicKeyKind(own.publicKey) !== 'xwing') return 0;
		let resealed = 0;
		for (const { noteId, from, noteKey } of reseals) {
			const before = sealedNoteKeyInfo(decode(from));
			const after = sealedNoteKeyInfo(decode(noteKey));
			if (!before || after?.kind !== 'xwing' || after.keys !== before.keys) continue;
			resealed += tx
				.update(userNotes)
				.set({ noteKey, changedAt: changeStamp() })
				.where(
					and(
						eq(userNotes.userId, userId),
						eq(userNotes.noteId, noteId),
						eq(userNotes.noteKey, from)
					)
				)
				.run().changes;
		}
		return resealed;
	});
}

// --- Rotating a note's key ---

/** The earliest key generation whose key a note's ring still has at a key generation. */
const oldestKeptGeneration = (generation: number) =>
	generation + 1 - noteKeysAtGeneration(generation);

/**
 * What still needs a key that rotating a note's key to `newGeneration` would drop from its ring,
 * which keeps at most `MAX_NOTE_KEYS`: tags of someone else who has the note, encrypted with it
 * (the owner's are encrypted again by the rotation itself), or versions of its history. They'd no
 * longer decrypt, so the rotation waits until their apps have encrypted them again: tags on their
 * next upkeep, history on the owner's (it's listed in `versions`).
 */
export function keyStillNeeded(
	tx: Transaction,
	noteId: string,
	ownerId: string,
	newGeneration: number
): 'tags' | 'versions' | null {
	const oldest = oldestKeptGeneration(newGeneration);
	if (oldest === 0) return null;
	const staleTags = tx
		.select({ userId: userNotes.userId })
		.from(userNotes)
		.where(
			and(
				eq(userNotes.noteId, noteId),
				ne(userNotes.userId, ownerId),
				gt(sql`length(${userNotes.tags})`, 0),
				lt(userNotes.tagsKeyGeneration, oldest)
			)
		)
		.get();
	if (staleTags) return 'tags';
	const staleVersion = tx
		.select({ noteId: noteVersions.noteId })
		.from(noteVersions)
		.where(and(eq(noteVersions.noteId, noteId), lt(noteVersions.keyGeneration, oldest)))
		.get();
	return staleVersion ? 'versions' : null;
}

/** A note's key, rotated: its content and the owner's tags encrypted with the new key. */
export interface Rotation {
	/** The key generation the note had, which it must still have. */
	keyGeneration: number;
	/** The note's `updatedAt` that was encrypted again, which must still be the stored one. */
	updatedAt: number;
	content: string;
	/** The owner's tags as they were (null for none), and encrypted again. */
	tagsUpdatedAt: number | null;
	tags: string | null;
	/** The new key ring, sealed for everyone who has the note. */
	noteKeys: { userId: string; noteKey: string }[];
}

/** Checks a rotation, or says what's wrong. */
export function parseRotation(body: unknown): Rotation | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { keyGeneration, updatedAt, content, tagsUpdatedAt, tags, noteKeys } = body;
	if (!Number.isSafeInteger(keyGeneration) || (keyGeneration as number) < 0) {
		return { problem: 'keyGeneration is required' };
	}
	if (!isClientTime(updatedAt)) return { problem: 'updatedAt is required' };
	if (typeof content !== 'string' || !content || !BASE64.test(content)) {
		return { problem: 'content must be base64' };
	}
	if (tagsUpdatedAt !== null && !isClientTime(tagsUpdatedAt)) {
		return { problem: 'tagsUpdatedAt must be a time or null' };
	}
	if (tags !== null && (typeof tags !== 'string' || !BASE64.test(tags))) {
		return { problem: 'tags must be base64 or null' };
	}
	if (!Array.isArray(noteKeys) || noteKeys.length === 0 || noteKeys.length > MAX_BATCH) {
		return { problem: 'noteKeys is required' };
	}
	if (
		!noteKeys.every(
			(item) =>
				isObject(item) &&
				typeof item.userId === 'string' &&
				isBase64(item.noteKey, MAX_NOTE_KEY_LENGTH)
		)
	) {
		return { problem: 'Every note key needs a userId and a noteKey in base64' };
	}
	return {
		keyGeneration: keyGeneration as number,
		updatedAt,
		content,
		tagsUpdatedAt: tagsUpdatedAt as number | null,
		tags: tags as string | null,
		noteKeys: noteKeys as Rotation['noteKeys']
	};
}

export type RotationResult =
	| { status: 200; body: { keyGeneration: number } }
	| { status: 400 | 403 | 404 | 409 | 410; body: { message: string; code: string } };

const refuse = (
	status: 400 | 403 | 404 | 409 | 410,
	code: string,
	message: string
): RotationResult => ({ status, body: { message, code } });

/**
 * Rotates a note's key: its owner's app made a new key ring, with a new key in front, encrypted
 * the note's content and their own tags with it, and sealed it for everyone who has the note,
 * all with X-Wing. Only if nothing changed meanwhile: the note's text, the owner's tags, its key
 * and who has it. Otherwise it's a 409, to look again.
 *
 * Afterward, writes must use the new key generation, and the note's history is encrypted again
 * with `reencryptVersions`. Everyone's devices take the new key ring on their next sync.
 */
export function rotateNoteKey(userId: string, noteId: string, rotation: Rotation): RotationResult {
	return db.transaction((tx): RotationResult => {
		const note = tx.select().from(notes).where(eq(notes.id, noteId)).get();
		if (!note) return refuse(404, 'NOT_FOUND', 'Not found');
		if (note.owner !== userId) return refuse(403, 'NOT_OWNER', 'Only its owner can rotate its key');
		if (note.deletedAt || !note.content) return refuse(410, 'DELETED', 'The note was deleted');
		if (
			note.keyGeneration !== rotation.keyGeneration ||
			note.updatedAt.getTime() !== rotation.updatedAt
		) {
			return refuse(409, 'NOTE_CHANGED', 'The note changed meanwhile');
		}

		const rows = tx
			.select({
				userId: userNotes.userId,
				tags: userNotes.tags,
				tagsUpdatedAt: userNotes.tagsUpdatedAt
			})
			.from(userNotes)
			.where(eq(userNotes.noteId, noteId))
			.all();
		const ownRow = rows.find((row) => row.userId === userId);
		if (!ownRow) return refuse(409, 'NOTE_CHANGED', 'The note changed meanwhile');
		// Empty tags are none, as for the app (an app from before may have stored them so).
		const hasTags = !!ownRow.tags && (ownRow.tags as Buffer).length > 0;
		if (
			(ownRow.tagsUpdatedAt?.getTime() ?? null) !== rotation.tagsUpdatedAt ||
			hasTags !== (rotation.tags !== null)
		) {
			return refuse(409, 'TAGS_CHANGED', 'The tags changed meanwhile');
		}

		const sealedFor = new Map(rotation.noteKeys.map((item) => [item.userId, item.noteKey]));
		if (sealedFor.size !== rows.length || !rows.every((row) => sealedFor.has(row.userId))) {
			return refuse(409, 'MEMBERS_CHANGED', 'Who has the note changed meanwhile');
		}
		const newGeneration = note.keyGeneration + 1;
		for (const row of rows) {
			const member = tx
				.select({ publicKey: user.publicKey, legacyPublicKey: user.legacyPublicKey })
				.from(user)
				.where(eq(user.id, row.userId))
				.get()!;
			const keys = toUserKeys(member);
			if (publicKeyKind(keys.publicKey) !== 'xwing') {
				return refuse(409, 'NOT_UPGRADED', 'Someone who has the note hasn’t upgraded yet');
			}
			const noteKey = sealedFor.get(row.userId)!;
			if (sealedNoteKeyInfo(decode(noteKey))?.kind !== 'xwing') {
				return refuse(400, 'NOT_XWING', 'The new key must be sealed with X-Wing');
			}
			const problem = noteKeyProblem(noteKey, keys, newGeneration);
			if (problem) return refuse(problem.status, 'BAD_KEY', problem.message);
		}
		if (keyStillNeeded(tx, noteId, userId, newGeneration)) {
			return refuse(409, 'KEY_STILL_NEEDED', 'The key the rotation would drop is still in use');
		}

		tx.update(notes)
			.set({
				content: Buffer.from(rotation.content, 'base64'),
				keyGeneration: newGeneration,
				keyExposed: false,
				changedAt: changeStamp()
			})
			.where(eq(notes.id, noteId))
			.run();
		for (const row of rows) {
			tx.update(userNotes)
				.set({
					noteKey: sealedFor.get(row.userId)!,
					changedAt: changeStamp(),
					...(row.userId === userId && {
						tags: rotation.tags === null ? null : Buffer.from(rotation.tags, 'base64'),
						tagsKeyGeneration: newGeneration
					})
				})
				.where(and(eq(userNotes.noteId, noteId), eq(userNotes.userId, row.userId)))
				.run();
		}
		return { status: 200, body: { keyGeneration: newGeneration } };
	});
}

// --- Encrypting history again ---

export interface VersionReencryption {
	/** The note's current key generation, which the versions are now encrypted with. */
	keyGeneration: number;
	versions: { updatedAt: number; content: string }[];
}

/** Checks versions encrypted again, or says what's wrong. */
export function parseVersionReencryption(body: unknown): VersionReencryption | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { keyGeneration, versions } = body;
	if (!Number.isSafeInteger(keyGeneration) || (keyGeneration as number) < 1) {
		return { problem: 'keyGeneration is required' };
	}
	if (!Array.isArray(versions) || versions.length > MAX_BATCH) {
		return { problem: `versions must be a list of at most ${MAX_BATCH}` };
	}
	if (
		!versions.every(
			(version) =>
				isObject(version) &&
				Number.isSafeInteger(version.updatedAt) &&
				typeof version.content === 'string' &&
				version.content.length > 0 &&
				BASE64.test(version.content)
		)
	) {
		return { problem: 'Every version needs an updatedAt, and its content in base64' };
	}
	return {
		keyGeneration: keyGeneration as number,
		versions: versions as VersionReencryption['versions']
	};
}

/**
 * Replaces versions of a note's history with the same, encrypted with the note's current key, by
 * its owner. Only versions encrypted with an earlier key are replaced, and only while the key is
 * still the one they were encrypted with.
 */
export function reencryptVersions(
	userId: string,
	noteId: string,
	{ keyGeneration, versions }: VersionReencryption
):
	| { status: 200; body: { updated: number } }
	| { status: 403 | 404 | 409; body: { message: string } } {
	return db.transaction((tx) => {
		const note = tx
			.select({ owner: notes.owner, keyGeneration: notes.keyGeneration })
			.from(notes)
			.where(eq(notes.id, noteId))
			.get();
		if (!note) return { status: 404, body: { message: 'Not found' } };
		if (note.owner !== userId) return { status: 403, body: { message: 'Forbidden' } };
		if (note.keyGeneration !== keyGeneration) {
			return { status: 409, body: { message: 'The note’s key changed meanwhile' } };
		}
		let updated = 0;
		for (const version of versions) {
			updated += tx
				.update(noteVersions)
				.set({ content: Buffer.from(version.content, 'base64'), keyGeneration })
				.where(
					and(
						eq(noteVersions.noteId, noteId),
						eq(noteVersions.updatedAt, new Date(version.updatedAt)),
						lt(noteVersions.keyGeneration, keyGeneration)
					)
				)
				.run().changes;
		}
		return { status: 200, body: { updated } };
	});
}
