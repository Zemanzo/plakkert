// Recovery keys: a random secret the user writes down, as a second way to unlock their private key
// when they forget their password. The server stores the private key encrypted with it, and a
// hash of a separate auth key derived from it, to tell whether the recovery key is right before
// it hands over that encrypted private key. See `src/lib/server/recovery.ts`.
//
// It's random rather than chosen, so it needs no slow key derivation to be hard to guess: 256 bits
// can't be brute forced, not even by the server, and not with a quantum computer either, which
// would halve that to 128. Keys made before were 160 bits; they still work until replaced.

import { encodeKey } from './PrivateKey';

/** Crockford's base32: no I, L, O or U, so it reads back without mixing up letters and digits. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SECRET_BYTES = 32;
/** Recovery keys made before they were 256 bits, which are still accepted. */
const LEGACY_SECRET_BYTES = 20;
/** Characters for a secret: 5 bits each, the last one padded with zeros. */
const lengthFor = (secretBytes: number) => Math.ceil((secretBytes * 8) / 5);
/** 256 bits are 52 characters, shown as 13 groups of 4; 160 bits were 32, in 8 groups. */
const SECRET_BYTES_BY_LENGTH = new Map(
	[SECRET_BYTES, LEGACY_SECRET_BYTES].map((bytes) => [lengthFor(bytes), bytes])
);
const GROUP_LENGTH = 4;

/** Like the auth key's salt prefix: what's derived for one purpose never matches another. */
const AUTH_INFO = 'plakkert-recovery-auth';
const ENCRYPTION_INFO = 'plakkert-recovery-encryption';

/** Copies into a Uint8Array that owns its whole buffer, as WebCrypto reads the entire view. */
const bytes = (data: Uint8Array) => new Uint8Array(data);

function toBase32(secret: Uint8Array) {
	let bits = 0;
	let value = 0;
	let text = '';
	for (const byte of secret) {
		value = ((value << 8) | byte) & 0xffff;
		bits += 8;
		while (bits >= 5) {
			text += ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	// What's left fills the last character, padded with zeros.
	if (bits > 0) text += ALPHABET[(value << (5 - bits)) & 31];
	return text;
}

/** Generates a new recovery key, as the text to show the user: groups of 4, e.g. `7K2M-…`. */
export function generateRecoveryKey() {
	const text = toBase32(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
	return text.match(new RegExp(`.{${GROUP_LENGTH}}`, 'g'))!.join('-');
}

/**
 * Reads a recovery key as typed: in any case, with or without dashes and spaces, and with the
 * letters that look like digits (O, I and L) read as those digits.
 *
 * @returns The secret, or null if it can't be a recovery key.
 */
export function parseRecoveryKey(text: string) {
	const normalized = text
		.toUpperCase()
		.replace(/[\s-]/g, '')
		.replace(/O/g, '0')
		.replace(/[IL]/g, '1');
	const secretBytes = SECRET_BYTES_BY_LENGTH.get(normalized.length);
	if (!secretBytes) return null;

	const secret = new Uint8Array(secretBytes);
	let bits = 0;
	let value = 0;
	let index = 0;
	for (const character of normalized) {
		const digit = ALPHABET.indexOf(character);
		if (digit === -1) return null;
		value = ((value << 5) | digit) & 0xffff;
		bits += 5;
		if (bits >= 8) {
			secret[index++] = (value >>> (bits - 8)) & 0xff;
			bits -= 8;
		}
	}
	// The padding of the last character is zeros, so a typo there isn't taken for another key.
	if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
	return secret;
}

async function hkdf(secret: Uint8Array) {
	return crypto.subtle.importKey('raw', bytes(secret), 'HKDF', false, ['deriveBits', 'deriveKey']);
}

const params = (info: string): HkdfParams => ({
	name: 'HKDF',
	hash: 'SHA-256',
	salt: new Uint8Array(),
	info: new TextEncoder().encode(info)
});

/**
 * What a recovery key unlocks: the auth key that the server checks, as base64, and the key that
 * the private key is encrypted with.
 */
export async function deriveRecoveryKeys(secret: Uint8Array) {
	const key = await hkdf(secret);
	const [authKey, encryptionKey] = await Promise.all([
		crypto.subtle.deriveBits(params(AUTH_INFO), key, 256),
		crypto.subtle.deriveKey(params(ENCRYPTION_INFO), key, { name: 'AES-GCM', length: 256 }, false, [
			'encrypt',
			'decrypt'
		])
	]);
	return { authKey: encodeKey(new Uint8Array(authKey)), encryptionKey };
}

/**
 * Encrypts the private key with a recovery key, for the server to keep.
 *
 * @param recoveryKey As shown to the user, from {@link generateRecoveryKey}.
 */
export async function sealWithRecoveryKey(privateKey: Uint8Array, recoveryKey: string) {
	const secret = parseRecoveryKey(recoveryKey);
	if (!secret) throw new Error('Not a recovery key');
	const { authKey, encryptionKey } = await deriveRecoveryKeys(secret);
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const encryptedKey = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv: nonce },
		encryptionKey,
		bytes(privateKey)
	);
	return {
		recoveryAuthKey: authKey,
		privateKey: encodeKey(new Uint8Array(encryptedKey)),
		nonce: encodeKey(nonce)
	};
}

/** Decrypts the private key that was encrypted with a recovery key. Rejects if it's the wrong one. */
export async function openWithRecoveryKey(
	encryptedKey: Uint8Array,
	nonce: Uint8Array,
	encryptionKey: CryptoKey
) {
	const privateKey = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: bytes(nonce) },
		encryptionKey,
		bytes(encryptedKey)
	);
	return new Uint8Array(privateKey);
}
