import _sodium from 'libsodium-wrappers';

// Public-key encryption and note keys, shared by the app and the server.
//
// Every user has a key pair. What's sealed with their public key, only their private key opens:
// the keys of their notes, their synced settings. Since 2026-12, key pairs are X-Wing, which
// combines X25519 with ML-KEM-768, so what's sealed stays secret even to someone who records it
// now and gets a quantum computer later. Before, they were X25519 alone (libsodium's sealed
// boxes), which a quantum computer could break. Accounts from before then get an X-Wing key pair
// when they next log in, and keep their X25519 private key in it, to open what's still sealed to
// the old public key until it's sealed again. See docs/encryption.md.
//
// Formats. X-Wing ones start with the version byte `XWING`, X25519 ones have none:
// - Public key: X25519: its 32 bytes. X-Wing: XWING, then its 1216 bytes.
// - Private key: X25519: its 32 bytes. X-Wing: XWING, then its 32-byte seed, then for accounts
//   from before X-Wing, their X25519 private key.
// - Sealed box: X25519: libsodium's crypto_box_seal. X-Wing: XWING, then the X-Wing ciphertext
//   (1120 bytes), then the message encrypted with crypto_secretbox, with a key derived from the
//   shared secret and an all-zero nonce, which is safe as every key is used only once.
//
// Note keys: every note has its own key, which its content, history and tags are encrypted with,
// and which is sealed for each user who has the note. What's sealed is a key ring: the current
// key, followed by earlier ones, newest first, 32 bytes each. New things are always encrypted
// with the current key; the earlier ones are only there to read what was encrypted before the key
// was rotated, e.g. on a device that hadn't synced yet. A note's key is rotated when it may have
// been sealed with X25519, so that what's written afterward is safe from quantum computers too.

export type Sodium = typeof _sodium;

/** libsodium, once its WebAssembly has loaded. */
export async function loadSodium(): Promise<Sodium> {
	await _sodium.ready;
	return _sodium;
}

/** The version byte of X-Wing keys and sealed boxes. */
export const XWING = 2;

const X25519_KEY_BYTES = 32;
const XWING_SEED_BYTES = 32;
const XWING_PUBLIC_KEY_BYTES = 1216;
const XWING_CIPHERTEXT_BYTES = 1120;
const SECRETBOX_MAC_BYTES = 16;
const SECRETBOX_NONCE_BYTES = 24;
/** What crypto_box_seal adds to a message: an ephemeral public key and a MAC. */
const X25519_SEAL_BYTES = 48;
/** What an X-Wing sealed box adds to a message. */
const XWING_SEAL_BYTES = 1 + XWING_CIPHERTEXT_BYTES + SECRETBOX_MAC_BYTES;
/** Keys derived for X-Wing sealed boxes are for that only. Used as the BLAKE2b key. */
const XWING_SEAL_CONTEXT = new TextEncoder().encode('plakkert-sealed-box-xwing');
const ZERO_NONCE = new Uint8Array(SECRETBOX_NONCE_BYTES);

export const NOTE_KEY_BYTES = 32;
/** A note's key ring keeps at most this many keys; the oldest go first. */
export const MAX_NOTE_KEYS = 8;

/** The kinds of keys and sealed boxes. */
export type KeyKind = 'x25519' | 'xwing';

const concat = (...parts: Uint8Array[]) => {
	const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}
	return result;
};

/** Whether two byte arrays are the same. Not in constant time: for public values only. */
export const sameBytes = (a: Uint8Array, b: Uint8Array) =>
	a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The kind of a public key, or null if it isn't one. */
export function publicKeyKind(publicKey: Uint8Array): KeyKind | null {
	if (publicKey.length === X25519_KEY_BYTES) return 'x25519';
	if (publicKey.length === 1 + XWING_PUBLIC_KEY_BYTES && publicKey[0] === XWING) return 'xwing';
	return null;
}

/** The parts of a private key: an X-Wing seed and/or an X25519 private key. */
interface PrivateKeyParts {
	xwingSeed: Uint8Array | null;
	x25519: Uint8Array | null;
}

function privateKeyParts(privateKey: Uint8Array): PrivateKeyParts | null {
	if (privateKey.length === X25519_KEY_BYTES) return { xwingSeed: null, x25519: privateKey };
	const xwingEnd = 1 + XWING_SEED_BYTES;
	if (
		privateKey[0] === XWING &&
		(privateKey.length === xwingEnd || privateKey.length === xwingEnd + X25519_KEY_BYTES)
	) {
		return {
			xwingSeed: privateKey.subarray(1, xwingEnd),
			x25519: privateKey.length > xwingEnd ? privateKey.subarray(xwingEnd) : null
		};
	}
	return null;
}

/** Whether a private key is X25519 alone, from before X-Wing, and should be upgraded. */
export const isX25519PrivateKey = (privateKey: Uint8Array) =>
	privateKey.length === X25519_KEY_BYTES;

/** What a sealed note key ring is: the kind of box, and how many keys are in it. */
export interface SealedNoteKeyInfo {
	kind: KeyKind;
	keys: number;
}

/**
 * Tells the kind of a sealed note key ring from its length alone, without opening it. The two
 * kinds can't be mistaken for each other: their lengths differ by a number that isn't a multiple
 * of the key size. Null if it can't be one.
 */
export function sealedNoteKeyInfo(sealed: Uint8Array): SealedNoteKeyInfo | null {
	const fits = (overhead: number) => {
		const ringBytes = sealed.length - overhead;
		const keys = ringBytes / NOTE_KEY_BYTES;
		return ringBytes > 0 && Number.isInteger(keys) && keys <= MAX_NOTE_KEYS ? keys : null;
	};
	const xwingKeys = sealed[0] === XWING ? fits(XWING_SEAL_BYTES) : null;
	if (xwingKeys) return { kind: 'xwing', keys: xwingKeys };
	const x25519Keys = fits(X25519_SEAL_BYTES);
	if (x25519Keys) return { kind: 'x25519', keys: x25519Keys };
	return null;
}

/**
 * Whether a user can open a box of the given kind: X-Wing ones with an X-Wing key pair, X25519
 * ones with an X25519 key pair, or with an X-Wing one that kept the account's X25519 key.
 *
 * @param legacyPublicKey The account's X25519 public key from before X-Wing, if it has one.
 */
export function canOpen(kind: KeyKind, publicKey: Uint8Array, legacyPublicKey: Uint8Array | null) {
	return publicKeyKind(publicKey) === kind || (kind === 'x25519' && legacyPublicKey !== null);
}

/** How many keys a note's ring has at a key generation: one more with every rotation. */
export const noteKeysAtGeneration = (generation: number) => Math.min(generation + 1, MAX_NOTE_KEYS);

/** The keys in a note's key ring, newest first. Throws if it isn't one. */
export function noteKeysIn(ring: Uint8Array): Uint8Array[] {
	const count = ring.length / NOTE_KEY_BYTES;
	if (!Number.isInteger(count) || count < 1 || count > MAX_NOTE_KEYS) {
		throw new Error('Not a note key ring');
	}
	return Array.from({ length: count }, (_, i) =>
		ring.subarray(i * NOTE_KEY_BYTES, (i + 1) * NOTE_KEY_BYTES)
	);
}

/** A key ring with a new current key, keeping as many earlier ones as fit. */
export function rotateNoteKeyRing(ring: Uint8Array, newKey: Uint8Array): Uint8Array {
	noteKeysIn(ring);
	if (newKey.length !== NOTE_KEY_BYTES) throw new Error('Not a note key');
	return concat(newKey, ring).slice(0, MAX_NOTE_KEYS * NOTE_KEY_BYTES);
}

/** Something decrypted with a note key ring, and which key it was: 0 for the current one. */
export interface Decrypted {
	plaintext: Uint8Array;
	keyIndex: number;
}

/**
 * Key pairs, sealed boxes and note key rings, with libsodium loaded (see {@link loadSodium}).
 * All synchronous, so the server can use them inside a database transaction.
 */
export function keysWith(s: Sodium) {
	function xwingPublicKey(seed: Uint8Array) {
		const { publicKey } = s.crypto_kem_xwing_seed_keypair(seed);
		return concat(Uint8Array.of(XWING), publicKey);
	}

	function sealXwing(message: Uint8Array | string, publicKey: Uint8Array) {
		const { ciphertext, sharedSecret } = s.crypto_kem_xwing_enc(publicKey.subarray(1));
		const key = s.crypto_generichash(32, sharedSecret, XWING_SEAL_CONTEXT);
		const box = s.crypto_secretbox_easy(message, ZERO_NONCE, key);
		s.memzero(key);
		s.memzero(sharedSecret);
		return concat(Uint8Array.of(XWING), ciphertext, box);
	}

	function openXwing(sealed: Uint8Array, seed: Uint8Array) {
		const ciphertextEnd = 1 + XWING_CIPHERTEXT_BYTES;
		// A wrong key gives a wrong shared secret rather than an error (ML-KEM's implicit
		// rejection), so it's the secretbox that tells.
		const sharedSecret = s.crypto_kem_xwing_dec(sealed.subarray(1, ciphertextEnd), seed);
		const key = s.crypto_generichash(32, sharedSecret, XWING_SEAL_CONTEXT);
		try {
			return s.crypto_secretbox_open_easy(sealed.subarray(ciphertextEnd), ZERO_NONCE, key);
		} finally {
			s.memzero(key);
			s.memzero(sharedSecret);
		}
	}

	function partsOf(privateKey: Uint8Array) {
		const parts = privateKeyParts(privateKey);
		if (!parts) throw new Error('Not a private key');
		return parts;
	}

	function encryptWithNoteKey(message: Uint8Array | string, ring: Uint8Array): Uint8Array {
		const [current] = noteKeysIn(ring);
		const nonce = s.randombytes_buf(SECRETBOX_NONCE_BYTES);
		return concat(nonce, s.crypto_secretbox_easy(message, nonce, current));
	}

	function decryptWithNoteKey(encrypted: Uint8Array, ring: Uint8Array): Decrypted {
		const keys = noteKeysIn(ring);
		if (encrypted.length < SECRETBOX_NONCE_BYTES + SECRETBOX_MAC_BYTES) {
			throw new Error('Too short to be encrypted with a note key');
		}
		const nonce = encrypted.subarray(0, SECRETBOX_NONCE_BYTES);
		const ciphertext = encrypted.subarray(SECRETBOX_NONCE_BYTES);
		for (const [keyIndex, key] of keys.entries()) {
			try {
				return { plaintext: s.crypto_secretbox_open_easy(ciphertext, nonce, key), keyIndex };
			} catch {
				// Try the next, earlier key.
			}
		}
		throw new Error('None of the note’s keys fit');
	}

	return {
		/** A new X-Wing key pair, for a new account. */
		generateKeyPair() {
			const seed = s.randombytes_buf(XWING_SEED_BYTES);
			const privateKey = concat(Uint8Array.of(XWING), seed);
			s.memzero(seed);
			return { publicKey: xwingPublicKey(privateKey.subarray(1)), privateKey };
		},

		/**
		 * A new X-Wing key pair for an account from before X-Wing, which keeps its X25519 private key
		 * to open what's still sealed to it.
		 *
		 * @returns The new key pair, and the X25519 public key that the account had.
		 */
		upgradeKeyPair(x25519PrivateKey: Uint8Array) {
			if (!isX25519PrivateKey(x25519PrivateKey)) throw new Error('Not an X25519 private key');
			const seed = s.randombytes_buf(XWING_SEED_BYTES);
			const privateKey = concat(Uint8Array.of(XWING), seed, x25519PrivateKey);
			s.memzero(seed);
			return {
				publicKey: xwingPublicKey(privateKey.subarray(1, 1 + XWING_SEED_BYTES)),
				privateKey,
				legacyPublicKey: s.crypto_scalarmult_base(x25519PrivateKey)
			};
		},

		/** The public key of a private key, to check that the two belong together. */
		publicKeyOf(privateKey: Uint8Array) {
			const { xwingSeed, x25519 } = partsOf(privateKey);
			return xwingSeed ? xwingPublicKey(xwingSeed) : s.crypto_scalarmult_base(x25519!);
		},

		/**
		 * The X25519 public key whose boxes a private key can open: its own, for an X25519 key, or the
		 * account's from before X-Wing. Null for X-Wing keys of accounts made since.
		 */
		x25519PublicKeyOf(privateKey: Uint8Array) {
			const { x25519 } = partsOf(privateKey);
			return x25519 ? s.crypto_scalarmult_base(x25519) : null;
		},

		/** Seals a message so that only the owner of the public key can open it. */
		seal(message: Uint8Array | string, publicKey: Uint8Array): Uint8Array {
			const kind = publicKeyKind(publicKey);
			if (kind === 'xwing') return sealXwing(message, publicKey);
			if (kind === 'x25519') return s.crypto_box_seal(message, publicKey);
			throw new Error('Not a public key');
		},

		/**
		 * Opens a sealed box, of either kind that the private key can open.
		 *
		 * @returns The message, and the kind of box it was in: an X25519 one should be sealed again.
		 * @throws If the box isn't for this key, or was changed.
		 */
		open(sealed: Uint8Array, privateKey: Uint8Array): { message: Uint8Array; kind: KeyKind } {
			const { xwingSeed, x25519 } = partsOf(privateKey);
			// An X25519 box can start with the version byte too, by chance. Both kinds authenticate
			// what's in them, so trying both can't open one as the other.
			if (xwingSeed && sealed[0] === XWING && sealed.length >= XWING_SEAL_BYTES) {
				try {
					return { message: openXwing(sealed, xwingSeed), kind: 'xwing' };
				} catch (error) {
					if (!x25519) throw error;
				}
			}
			if (x25519 && sealed.length >= X25519_SEAL_BYTES) {
				const publicKey = s.crypto_scalarmult_base(x25519);
				return { message: s.crypto_box_seal_open(sealed, publicKey, x25519), kind: 'x25519' };
			}
			throw new Error('This box can’t be opened with this key');
		},

		/** A new random note key. */
		generateNoteKey(): Uint8Array {
			return s.crypto_secretbox_keygen();
		},

		/** Encrypts with the current key of a note's key ring. The nonce comes first. */
		encryptWithNoteKey,

		/**
		 * Decrypts what was encrypted with any key of a note's key ring.
		 *
		 * @throws If none of its keys fit, or it was changed.
		 */
		decryptWithNoteKey,

		/**
		 * The same, encrypted with the current key of the ring: as it is, if it was already, or
		 * encrypted again, if it was encrypted with an earlier key.
		 */
		reencryptWithNoteKey(encrypted: Uint8Array, ring: Uint8Array): Uint8Array {
			const { plaintext, keyIndex } = decryptWithNoteKey(encrypted, ring);
			return keyIndex === 0 ? encrypted : encryptWithNoteKey(plaintext, ring);
		}
	};
}

export type Keys = ReturnType<typeof keysWith>;

/** {@link keysWith}, once libsodium has loaded. */
export const loadKeys = async () => keysWith(await loadSodium());
