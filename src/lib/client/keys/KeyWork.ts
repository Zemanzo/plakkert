import { noteKeysIn, publicKeyKind, rotateNoteKeyRing, sameBytes, type Keys } from '#lib/keys.js';

// What the app does to keep a user's notes safe from quantum computers, given what the server
// says is left to do (see `keyUpkeep` in `src/lib/server/keys.ts`): working out what to send back.
// No requests or storage here, so it can be tested against the server's side directly. See
// `KeyUpkeep.ts` for the rest.

/** Base64, also of big content, in browsers and Node alike. */
export function toBase64(bytes: Uint8Array) {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export const fromBase64 = (text: string) =>
	Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** The user's X-Wing public key, or null while their key pair is X25519 alone. */
function ownXwingPublicKey(keys: Keys, privateKey: Uint8Array) {
	const publicKey = keys.publicKeyOf(privateKey);
	return publicKeyKind(publicKey) === 'xwing' ? publicKey : null;
}

// --- Sealing note keys again ---

/** A note key of the user's still sealed with X25519, as the server lists it. */
export interface ResealItem {
	noteId: string;
	noteKey: string;
}

/** A note key sealed again with X-Wing, and what it was, for the server to check. */
export interface Reseal {
	noteId: string;
	from: string;
	noteKey: string;
}

/**
 * Seals the user's note key rings that are sealed with X25519 again, with their X-Wing public key.
 * Rings that can't be opened are left out: they stay as they are.
 */
export function prepareReseals(keys: Keys, items: ResealItem[], privateKey: Uint8Array): Reseal[] {
	const publicKey = ownXwingPublicKey(keys, privateKey);
	if (!publicKey) return [];
	const reseals: Reseal[] = [];
	for (const { noteId, noteKey } of items) {
		try {
			const { message, kind } = keys.open(fromBase64(noteKey), privateKey);
			noteKeysIn(message);
			if (kind !== 'x25519') continue;
			reseals.push({ noteId, from: noteKey, noteKey: toBase64(keys.seal(message, publicKey)) });
		} catch (error) {
			console.warn(`Could not seal the key of note ${noteId} again`, error);
		}
	}
	return reseals;
}

// --- Rotating a note's key ---

/** A note whose key to rotate, as the server lists it. */
export interface RotationItem {
	noteId: string;
	keyGeneration: number;
	members: { userId: string; publicKey: string }[];
}

/** The note as the server has it (see `toNoteJson`), with the user's own key and tags. */
export interface StoredNote {
	content: string | null;
	noteKey: string;
	tags: string | null;
	tagsUpdatedAt: string | null;
	updatedAt: string;
	deletedAt: string | null;
	keyGeneration?: number;
}

/** What rotating a note's key sends to the server: see `parseRotation` there. */
export interface RotationBody {
	keyGeneration: number;
	updatedAt: number;
	content: string;
	tagsUpdatedAt: number | null;
	tags: string | null;
	noteKeys: { userId: string; noteKey: string }[];
}

/** Encrypts what was encrypted with any key of one ring with the current key of another. */
function reencryptWith(keys: Keys, encrypted: Uint8Array, from: Uint8Array, to: Uint8Array) {
	return keys.encryptWithNoteKey(keys.decryptWithNoteKey(encrypted, from).plaintext, to);
}

/**
 * Rotates a note's key: a new key in front of its ring, its content and the user's tags encrypted
 * with it, and the ring sealed for everyone who has the note, with X-Wing.
 *
 * @returns What to send, with the new ring, or null if the note isn't as the server listed it
 *   anymore, or can't be decrypted: then it's left for now.
 */
export function prepareRotation(
	keys: Keys,
	item: RotationItem,
	note: StoredNote,
	privateKey: Uint8Array
): { body: RotationBody; ring: Uint8Array } | null {
	if (note.deletedAt || note.content === null) return null;
	if ((note.keyGeneration ?? 0) !== item.keyGeneration) return null;
	const members = item.members.map((member) => ({
		userId: member.userId,
		publicKey: fromBase64(member.publicKey)
	}));
	if (!members.every((member) => publicKeyKind(member.publicKey) === 'xwing')) return null;

	const ring = keys.open(fromBase64(note.noteKey), privateKey).message;
	const rotated = rotateNoteKeyRing(ring, keys.generateNoteKey());
	const content = reencryptWith(keys, fromBase64(note.content), ring, rotated);
	// Empty tags are none, as when syncing: an app from before may have stored them so.
	const tags = !note.tags ? null : reencryptWith(keys, fromBase64(note.tags), ring, rotated);
	return {
		ring: rotated,
		body: {
			keyGeneration: item.keyGeneration,
			updatedAt: Date.parse(note.updatedAt),
			content: toBase64(content),
			tagsUpdatedAt: note.tagsUpdatedAt === null ? null : Date.parse(note.tagsUpdatedAt),
			tags: tags && toBase64(tags),
			noteKeys: members.map((member) => ({
				userId: member.userId,
				noteKey: toBase64(keys.seal(rotated, member.publicKey))
			}))
		}
	};
}

// --- Encrypting history again ---

/** A version of a note's history, as the server lists it. */
export interface StoredVersion {
	updatedAt: number;
	content: string;
	keyGeneration?: number;
}

export interface VersionBatch {
	keyGeneration: number;
	versions: { updatedAt: number; content: string }[];
}

/** About how much one request of versions may hold, well below the server's limit. */
export const VERSION_BATCH_BYTES = 256 * 1024;
const VERSION_BATCH_COUNT = 200;

/**
 * Encrypts the versions of a note's history that were encrypted with an earlier key with its
 * current one, in batches small enough for a request each. Versions that can't be decrypted are
 * left as they are.
 */
export function prepareVersionReencryption(
	keys: Keys,
	ring: Uint8Array,
	keyGeneration: number,
	versions: StoredVersion[]
): VersionBatch[] {
	const batches: VersionBatch[] = [];
	let batch: VersionBatch = { keyGeneration, versions: [] };
	let size = 0;
	for (const version of versions) {
		if ((version.keyGeneration ?? 0) >= keyGeneration) continue;
		let content: string;
		try {
			content = toBase64(keys.reencryptWithNoteKey(fromBase64(version.content), ring));
		} catch (error) {
			console.warn('Could not encrypt a version again', error);
			continue;
		}
		if (
			batch.versions.length > 0 &&
			(size + content.length > VERSION_BATCH_BYTES || batch.versions.length >= VERSION_BATCH_COUNT)
		) {
			batches.push(batch);
			batch = { keyGeneration, versions: [] };
			size = 0;
		}
		batch.versions.push({ updatedAt: version.updatedAt, content });
		size += content.length;
	}
	if (batch.versions.length > 0) batches.push(batch);
	return batches;
}

// --- What's kept on the device ---

/**
 * What was encrypted with an earlier key of a note's ring, encrypted with its current key, or
 * null if it already is.
 *
 * @throws If no key of the ring decrypts it.
 */
export function reencryptIfStale(keys: Keys, encrypted: Uint8Array, ring: Uint8Array) {
	const reencrypted = keys.reencryptWithNoteKey(encrypted, ring);
	return reencrypted === encrypted ? null : reencrypted;
}

/**
 * What was sealed for the user with X25519, such as their synced settings, sealed again with
 * their X-Wing public key, or null if it already is, or they don't have one yet.
 *
 * @throws If it can't be opened.
 */
export function resealIfX25519(keys: Keys, sealed: Uint8Array, privateKey: Uint8Array) {
	const publicKey = ownXwingPublicKey(keys, privateKey);
	if (!publicKey) return null;
	const { message, kind } = keys.open(sealed, privateKey);
	return kind === 'x25519' ? keys.seal(message, publicKey) : null;
}

/** Whether two sealed note keys are the same, e.g. to tell that one was sealed again. */
export const sameSealedKey = (a: Uint8Array, b: Uint8Array) => sameBytes(a, b);
