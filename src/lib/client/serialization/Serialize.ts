import { loadKeys, noteKeysIn, type KeyKind } from '#lib/keys.js';
import type { Note } from '../Database';
import { parseNoteUserData, serializeNoteUserData, type NoteTags } from '../tags/Tags';

// Encryption of notes and the user's own data. See `#lib/keys.js` for the keys: a note key is
// a key ring, its current key followed by earlier ones, which is what's sealed for every user who
// has the note.

/** The public key that belongs to a private key. */
export async function publicKeyOf(privateKey: Uint8Array) {
	return (await loadKeys()).publicKeyOf(privateKey);
}

/** Generates the key pair of a new account, which note keys are sealed with. */
export async function generateUserKeys() {
	return (await loadKeys()).generateKeyPair();
}

/** A key for a new note, as a key ring of one, and sealed for its owner. */
export async function getNoteKey(publicKey: Uint8Array) {
	const keys = await loadKeys();
	const noteKey = keys.generateNoteKey();
	return { noteKey, encryptedKey: keys.seal(noteKey, publicKey) };
}

/** Seals a note's key ring so that only the owner of the given public key can open it. */
export async function sealNoteKey(noteKey: Uint8Array, publicKey: Uint8Array) {
	noteKeysIn(noteKey);
	return (await loadKeys()).seal(noteKey, publicKey);
}

/**
 * Opens a sealed note key ring, and says what kind of box it was in: an X25519 one should be
 * sealed again (see `../keys/KeyUpkeep.ts`).
 */
export async function openNoteKey(encryptedKey: Uint8Array, privateKey: Uint8Array) {
	const { message, kind } = (await loadKeys()).open(encryptedKey, privateKey);
	noteKeysIn(message);
	return { noteKey: message, kind };
}

/** Opens a sealed note key ring. */
export async function decryptNoteKey(encryptedKey: Uint8Array, privateKey: Uint8Array) {
	return (await openNoteKey(encryptedKey, privateKey)).noteKey;
}

const parseJson = (bytes: Uint8Array): unknown => {
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		throw new Error('Failed to parse decrypted data', { cause: error });
	}
};

/** Encrypts a value as JSON with the current key of a note's key ring. The nonce comes first. */
async function encryptJson(value: unknown, noteKey: Uint8Array) {
	return (await loadKeys()).encryptWithNoteKey(JSON.stringify(value), noteKey);
}

/** Decrypts a value that was encrypted with {@link encryptJson}, with any key of the ring. */
async function decryptJson(encryptedData: Uint8Array, noteKey: Uint8Array): Promise<unknown> {
	return parseJson((await loadKeys()).decryptWithNoteKey(encryptedData, noteKey).plaintext);
}

/**
 * The same encrypted data, encrypted with the current key of the note's key ring: as it is if it
 * already was, or encrypted again if it was encrypted with an earlier key, before the note's key
 * was rotated.
 */
export async function reencryptForNoteKey(encryptedData: Uint8Array, noteKey: Uint8Array) {
	return (await loadKeys()).reencryptWithNoteKey(encryptedData, noteKey);
}

export async function encryptNote(data: Note['data'], noteKey: Uint8Array) {
	return {
		encryptedData: await encryptJson(data, noteKey)
	};
}

/** Decrypts note data that was encrypted with {@link encryptNote}. */
export async function decryptNoteData(encryptedData: Uint8Array, noteKey: Uint8Array) {
	return (await decryptJson(encryptedData, noteKey)) as Note['data'];
}

/**
 * Encrypts a user's tags for a note with the note key, so the server can't read them, together
 * with the message shown while the note is hidden.
 */
export async function encryptTags(tags: NoteTags, noteKey: Uint8Array, hiddenMessage = '') {
	return encryptJson(serializeNoteUserData({ tags, hiddenMessage }), noteKey);
}

/** Decrypts the tags and message that were encrypted with {@link encryptTags}. */
export async function decryptNoteUserData(encryptedTags: Uint8Array, noteKey: Uint8Array) {
	return parseNoteUserData(await decryptJson(encryptedTags, noteKey));
}

/** Decrypts just the tags that were encrypted with {@link encryptTags}. */
export async function decryptTags(encryptedTags: Uint8Array, noteKey: Uint8Array) {
	return (await decryptNoteUserData(encryptedTags, noteKey)).tags;
}

/**
 * Encrypts a value as JSON with the user's public key, for data that belongs
 * to the user rather than to a note, such as their synced settings.
 */
export async function encryptForUser(value: unknown, publicKey: Uint8Array) {
	return (await loadKeys()).seal(JSON.stringify(value), publicKey);
}

/**
 * Decrypts a value that was encrypted with {@link encryptForUser}, and says what kind of box it
 * was in: an X25519 one should be encrypted again.
 */
export async function openForUser(
	encrypted: Uint8Array,
	privateKey: Uint8Array
): Promise<{ value: unknown; kind: KeyKind }> {
	const { message, kind } = (await loadKeys()).open(encrypted, privateKey);
	return { value: parseJson(message), kind };
}

/** Decrypts a value that was encrypted with {@link encryptForUser}. */
export async function decryptForUser(encrypted: Uint8Array, privateKey: Uint8Array) {
	return (await openForUser(encrypted, privateKey)).value;
}
