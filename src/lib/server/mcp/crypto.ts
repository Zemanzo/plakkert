import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import _sodium from 'libsodium-wrappers';
import { keysWith, noteKeysIn } from '#lib/keys.js';
import { WRAP_KEY_CONTEXT } from '#lib/mcp.js';

// Cryptography for MCP access, on the server. Notes stay encrypted as always; they're only
// decrypted while an MCP client with a valid token asks for them, with the user's private key as
// unwrapped with the secret in that token. See `oauthGrants` in the schema.

async function sodium() {
	await _sodium.ready;
	return _sodium;
}

/** A random identifier or secret, as base64url without padding: safe in URLs and headers. */
export const randomToken = (bytes: number) => randomBytes(bytes).toString('base64url');

export const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

/** Compares two hashes in constant time, so the time taken doesn't tell how much matched. */
export function sameHash(a: string, b: string) {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Splits a code or token, `<id>.<secret>`, where the secret is 32 random bytes. Returns null for
 * anything else, so malformed input is rejected before it gets near the database.
 */
export function parseSecretToken(token: string) {
	const match = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(token);
	if (!match) return null;
	const secret = Buffer.from(match[2], 'base64url');
	return secret.length === 32 ? { id: match[1], secret: new Uint8Array(secret) } : null;
}

/**
 * Decrypts the user's private key that their browser encrypted for a grant (see
 * `src/lib/client/mcp/Grant.ts`), and checks that it belongs to their public key.
 *
 * @returns The private key, or null if the secret doesn't fit or the key isn't theirs, e.g. after
 *   the account's keys were upgraded to X-Wing.
 */
export async function unwrapPrivateKey(
	wrappedKey: Uint8Array,
	secret: Uint8Array,
	publicKey: Uint8Array
) {
	const s = await sodium();
	const keys = keysWith(s);
	const nonceBytes = s.crypto_secretbox_NONCEBYTES;
	if (wrappedKey.length <= nonceBytes) return null;
	const key = s.crypto_generichash(s.crypto_secretbox_KEYBYTES, WRAP_KEY_CONTEXT, secret);
	try {
		const privateKey = s.crypto_secretbox_open_easy(
			wrappedKey.slice(nonceBytes),
			wrappedKey.slice(0, nonceBytes),
			key
		);
		let derived: Uint8Array;
		try {
			derived = keys.publicKeyOf(privateKey);
		} catch {
			s.memzero(privateKey);
			return null;
		}
		if (derived.length !== publicKey.length || !timingSafeEqual(derived, publicKey)) {
			s.memzero(privateKey);
			return null;
		}
		return privateKey;
	} catch {
		return null;
	} finally {
		s.memzero(key);
	}
}

/** Clears a private key from memory once it's no longer needed. */
export async function forget(privateKey: Uint8Array) {
	(await sodium()).memzero(privateKey);
}

/**
 * Encryption like the app's (see `src/lib/client/serialization/Serialize.ts` and `#lib/keys.js`),
 * synchronous once loaded, so changes can be decrypted, changed and encrypted again inside one
 * database transaction, where nothing else can change the note in between. Note keys are key
 * rings: what's decrypted may be encrypted with any of their keys, and what's encrypted always is
 * with the current one.
 */
export async function loadNoteCrypto() {
	const s = await sodium();
	const keys = keysWith(s);
	const parse = (bytes: Uint8Array): unknown => JSON.parse(s.to_string(bytes));
	return {
		/** Opens a note's key ring that was sealed to the user's public key. */
		openNoteKey(sealedKey: Uint8Array, privateKey: Uint8Array) {
			const ring = keys.open(sealedKey, privateKey).message;
			noteKeysIn(ring);
			return ring;
		},
		/** A key ring for a new note. */
		newNoteKey: () => keys.generateNoteKey(),
		/** Seals a note's key ring to a user's public key, so only they can decrypt it. */
		sealNoteKey: (noteKey: Uint8Array, publicKey: Uint8Array) => keys.seal(noteKey, publicKey),
		/** Decrypts JSON encrypted with any key of a note's key ring (nonce first). */
		decryptJson: (encrypted: Uint8Array, noteKey: Uint8Array): unknown =>
			parse(keys.decryptWithNoteKey(encrypted, noteKey).plaintext),
		/** Encrypts JSON with the current key of a note's key ring, with a new nonce in front. */
		encryptJson: (value: unknown, noteKey: Uint8Array) =>
			keys.encryptWithNoteKey(JSON.stringify(value), noteKey),
		/** Decrypts JSON the app encrypted for the user, with their public key. */
		openForUser: (encrypted: Uint8Array, privateKey: Uint8Array): unknown =>
			parse(keys.open(encrypted, privateKey).message),
		forget: (bytes: Uint8Array) => s.memzero(bytes)
	};
}

export type NoteCrypto = Awaited<ReturnType<typeof loadNoteCrypto>>;
