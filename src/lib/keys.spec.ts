import _sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import {
	canOpen,
	isX25519PrivateKey,
	loadKeys,
	MAX_NOTE_KEYS,
	NOTE_KEY_BYTES,
	noteKeysAtGeneration,
	noteKeysIn,
	publicKeyKind,
	rotateNoteKeyRing,
	sameBytes,
	sealedNoteKeyInfo,
	XWING,
	type Keys
} from './keys';

let keys: Keys;
let sodium: typeof _sodium;

beforeAll(async () => {
	keys = await loadKeys();
	await _sodium.ready;
	sodium = _sodium;
});

/** An account from before X-Wing: an X25519 key pair, as libsodium made them. */
const x25519KeyPair = () => {
	const { publicKey, privateKey } = sodium.crypto_box_keypair();
	return { publicKey, privateKey };
};

const ring = (count: number) =>
	new Uint8Array(Array.from({ length: count }, () => [...keys.generateNoteKey()]).flat());

describe('generateKeyPair', () => {
	it('makes an X-Wing key pair: a version byte, then a seed or the public key', () => {
		const { publicKey, privateKey } = keys.generateKeyPair();
		expect(privateKey).toHaveLength(33);
		expect(privateKey[0]).toBe(XWING);
		expect(publicKey).toHaveLength(1217);
		expect(publicKey[0]).toBe(XWING);
		expect(publicKeyKind(publicKey)).toBe('xwing');
		expect(isX25519PrivateKey(privateKey)).toBe(false);
	});

	it('makes a different one every time', () => {
		const a = keys.generateKeyPair();
		const b = keys.generateKeyPair();
		expect(sameBytes(a.privateKey, b.privateKey)).toBe(false);
		expect(sameBytes(a.publicKey, b.publicKey)).toBe(false);
	});

	it('has no X25519 key, as the account never had one', () => {
		expect(keys.x25519PublicKeyOf(keys.generateKeyPair().privateKey)).toBeNull();
	});
});

describe('upgradeKeyPair', () => {
	it('makes an X-Wing key pair that keeps the X25519 private key', () => {
		const old = x25519KeyPair();
		const { publicKey, privateKey, legacyPublicKey } = keys.upgradeKeyPair(old.privateKey);
		expect(privateKey).toHaveLength(65);
		expect(privateKey[0]).toBe(XWING);
		expect(sameBytes(privateKey.subarray(33), old.privateKey)).toBe(true);
		expect(publicKeyKind(publicKey)).toBe('xwing');
		expect(sameBytes(legacyPublicKey, old.publicKey)).toBe(true);
		expect(sameBytes(keys.x25519PublicKeyOf(privateKey)!, old.publicKey)).toBe(true);
	});

	it('only upgrades X25519 keys', () => {
		expect(() => keys.upgradeKeyPair(keys.generateKeyPair().privateKey)).toThrow();
		expect(() => keys.upgradeKeyPair(new Uint8Array(31))).toThrow();
	});
});

describe('publicKeyOf', () => {
	it('derives the public key of every kind of private key', () => {
		const fresh = keys.generateKeyPair();
		expect(sameBytes(keys.publicKeyOf(fresh.privateKey), fresh.publicKey)).toBe(true);

		const old = x25519KeyPair();
		expect(sameBytes(keys.publicKeyOf(old.privateKey), old.publicKey)).toBe(true);

		const upgraded = keys.upgradeKeyPair(old.privateKey);
		expect(sameBytes(keys.publicKeyOf(upgraded.privateKey), upgraded.publicKey)).toBe(true);
	});

	it('tells keys that don’t belong together apart', () => {
		const a = keys.generateKeyPair();
		const b = keys.generateKeyPair();
		expect(sameBytes(keys.publicKeyOf(a.privateKey), b.publicKey)).toBe(false);
	});

	it('refuses what isn’t a private key', () => {
		expect(() => keys.publicKeyOf(new Uint8Array(0))).toThrow();
		expect(() => keys.publicKeyOf(new Uint8Array(33))).toThrow(); // no version byte
		const wrongLength = new Uint8Array(40);
		wrongLength[0] = XWING;
		expect(() => keys.publicKeyOf(wrongLength)).toThrow();
	});
});

describe('publicKeyKind', () => {
	it('tells X25519 and X-Wing public keys apart, and refuses anything else', () => {
		expect(publicKeyKind(x25519KeyPair().publicKey)).toBe('x25519');
		expect(publicKeyKind(keys.generateKeyPair().publicKey)).toBe('xwing');
		expect(publicKeyKind(new Uint8Array(1217))).toBeNull(); // no version byte
		expect(publicKeyKind(new Uint8Array(1216))).toBeNull();
		expect(publicKeyKind(new Uint8Array(0))).toBeNull();
	});
});

describe('seal and open', () => {
	const message = new TextEncoder().encode('a note key, or settings');

	it('round-trips with an X-Wing key pair', () => {
		const { publicKey, privateKey } = keys.generateKeyPair();
		const sealed = keys.seal(message, publicKey);
		expect(sealed[0]).toBe(XWING);
		expect(sealed).toHaveLength(1137 + message.length);
		const opened = keys.open(sealed, privateKey);
		expect(opened.kind).toBe('xwing');
		expect(sameBytes(opened.message, message)).toBe(true);
	});

	it('seals strings as UTF-8', () => {
		const { publicKey, privateKey } = keys.generateKeyPair();
		const opened = keys.open(keys.seal('{"tagOrder":["Wörk"]}', publicKey), privateKey);
		expect(new TextDecoder().decode(opened.message)).toBe('{"tagOrder":["Wörk"]}');
	});

	it('seals differently every time', () => {
		const { publicKey } = keys.generateKeyPair();
		expect(sameBytes(keys.seal(message, publicKey), keys.seal(message, publicKey))).toBe(false);
	});

	it('still seals for X25519 keys, of accounts that haven’t upgraded yet', () => {
		const old = x25519KeyPair();
		const sealed = keys.seal(message, old.publicKey);
		expect(sealed).toHaveLength(48 + message.length);
		// The same as before X-Wing, so those accounts' older apps can open it too.
		expect(
			sameBytes(sodium.crypto_box_seal_open(sealed, old.publicKey, old.privateKey), message)
		).toBe(true);
		expect(keys.open(sealed, old.privateKey).kind).toBe('x25519');
	});

	it('opens what was sealed before X-Wing with an upgraded key, and says so', () => {
		const old = x25519KeyPair();
		const sealedBefore = sodium.crypto_box_seal(message, old.publicKey);
		const upgraded = keys.upgradeKeyPair(old.privateKey);

		const opened = keys.open(sealedBefore, upgraded.privateKey);
		expect(opened.kind).toBe('x25519');
		expect(sameBytes(opened.message, message)).toBe(true);

		const sealedAfter = keys.seal(message, upgraded.publicKey);
		expect(keys.open(sealedAfter, upgraded.privateKey).kind).toBe('xwing');
	});

	it('opens X25519 boxes that happen to start with the version byte', () => {
		const old = x25519KeyPair();
		const upgraded = keys.upgradeKeyPair(old.privateKey);
		// Long enough to look like an X-Wing box, starting with its version byte.
		const long = new Uint8Array(1200).fill(7);
		let sealed: Uint8Array;
		do sealed = sodium.crypto_box_seal(long, old.publicKey);
		while (sealed[0] !== XWING);
		expect(sameBytes(keys.open(sealed, upgraded.privateKey).message, long)).toBe(true);
	});

	it('doesn’t open X25519 boxes with a key that never had X25519', () => {
		const fresh = keys.generateKeyPair();
		const old = x25519KeyPair();
		expect(() => keys.open(keys.seal(message, old.publicKey), fresh.privateKey)).toThrow();
	});

	it('doesn’t open X-Wing boxes with an X25519 key', () => {
		const old = x25519KeyPair();
		const upgraded = keys.upgradeKeyPair(old.privateKey);
		expect(() => keys.open(keys.seal(message, upgraded.publicKey), old.privateKey)).toThrow();
	});

	it('doesn’t open boxes for someone else', () => {
		const alice = keys.generateKeyPair();
		const bob = keys.upgradeKeyPair(x25519KeyPair().privateKey);
		expect(() => keys.open(keys.seal(message, alice.publicKey), bob.privateKey)).toThrow();
		expect(() => keys.open(keys.seal(message, bob.publicKey), alice.privateKey)).toThrow();
	});

	it('notices any change to a box', () => {
		const { publicKey, privateKey } = keys.generateKeyPair();
		const sealed = keys.seal(message, publicKey);
		for (const index of [1, 500, 1120, 1121, sealed.length - 1]) {
			const changed = sealed.slice();
			changed[index] ^= 1;
			expect(() => keys.open(changed, privateKey), `byte ${index}`).toThrow();
		}
		expect(() => keys.open(sealed.subarray(0, sealed.length - 1), privateKey)).toThrow();
		expect(() => keys.open(new Uint8Array(0), privateKey)).toThrow();
	});

	it('refuses what isn’t a public key', () => {
		expect(() => keys.seal(message, new Uint8Array(100))).toThrow();
	});
});

describe('sealedNoteKeyInfo', () => {
	it('tells the kind and size of sealed key rings without opening them', () => {
		const xwing = keys.generateKeyPair();
		const old = x25519KeyPair();
		for (let count = 1; count <= MAX_NOTE_KEYS; count++) {
			expect(sealedNoteKeyInfo(keys.seal(ring(count), xwing.publicKey))).toEqual({
				kind: 'xwing',
				keys: count
			});
			expect(sealedNoteKeyInfo(keys.seal(ring(count), old.publicKey))).toEqual({
				kind: 'x25519',
				keys: count
			});
		}
	});

	it('never mistakes one kind for the other, whatever the first byte', () => {
		const old = x25519KeyPair();
		for (let i = 0; i < 300; i++) {
			const sealed = sodium.crypto_box_seal(ring(1), old.publicKey);
			expect(sealedNoteKeyInfo(sealed)?.kind).toBe('x25519');
		}
		// An X-Wing box without its version byte isn't one of either kind.
		const xwing = keys.seal(ring(1), keys.generateKeyPair().publicKey);
		expect(sealedNoteKeyInfo(Uint8Array.of(0, ...xwing.subarray(1)))).toBeNull();
	});

	it('refuses what can’t be a sealed key ring', () => {
		expect(sealedNoteKeyInfo(new Uint8Array(0))).toBeNull();
		expect(sealedNoteKeyInfo(new Uint8Array(48))).toBeNull(); // no key in it
		expect(sealedNoteKeyInfo(new Uint8Array(79))).toBeNull();
		expect(sealedNoteKeyInfo(new Uint8Array(48 + 32 * (MAX_NOTE_KEYS + 1)))).toBeNull();
		const tooMany = new Uint8Array(1137 + 32 * (MAX_NOTE_KEYS + 1));
		tooMany[0] = XWING;
		expect(sealedNoteKeyInfo(tooMany)).toBeNull();
		const unevenXwing = new Uint8Array(1137 + 33);
		unevenXwing[0] = XWING;
		expect(sealedNoteKeyInfo(unevenXwing)).toBeNull();
	});
});

describe('canOpen', () => {
	const xwing = Uint8Array.of(XWING, ...new Uint8Array(1216));
	const old = new Uint8Array(32);

	it('lets X-Wing key pairs open X-Wing boxes only, unless they kept an X25519 key', () => {
		expect(canOpen('xwing', xwing, null)).toBe(true);
		expect(canOpen('x25519', xwing, null)).toBe(false);
		expect(canOpen('x25519', xwing, old)).toBe(true);
	});

	it('lets X25519 key pairs open X25519 boxes only', () => {
		expect(canOpen('x25519', old, null)).toBe(true);
		expect(canOpen('xwing', old, null)).toBe(false);
	});
});

describe('note key rings', () => {
	it('splits a ring into its keys, newest first', () => {
		const keyRing = ring(3);
		const split = noteKeysIn(keyRing);
		expect(split).toHaveLength(3);
		expect(split.every((key) => key.length === NOTE_KEY_BYTES)).toBe(true);
		expect(sameBytes(split[0], keyRing.subarray(0, 32))).toBe(true);
		expect(sameBytes(split[2], keyRing.subarray(64))).toBe(true);
	});

	it('refuses what isn’t a ring', () => {
		expect(() => noteKeysIn(new Uint8Array(0))).toThrow();
		expect(() => noteKeysIn(new Uint8Array(33))).toThrow();
		expect(() => noteKeysIn(new Uint8Array(32 * (MAX_NOTE_KEYS + 1)))).toThrow();
	});

	it('puts a new key in front when rotating, and drops the oldest when full', () => {
		const first = ring(1);
		const second = keys.generateNoteKey();
		const rotated = rotateNoteKeyRing(first, second);
		expect(noteKeysIn(rotated)).toHaveLength(2);
		expect(sameBytes(noteKeysIn(rotated)[0], second)).toBe(true);
		expect(sameBytes(noteKeysIn(rotated)[1], first)).toBe(true);

		let full: Uint8Array = ring(MAX_NOTE_KEYS);
		const oldest = noteKeysIn(full)[MAX_NOTE_KEYS - 1].slice();
		full = rotateNoteKeyRing(full, keys.generateNoteKey());
		expect(noteKeysIn(full)).toHaveLength(MAX_NOTE_KEYS);
		expect(noteKeysIn(full).some((key) => sameBytes(key, oldest))).toBe(false);
	});

	it('refuses to rotate in something that isn’t a key', () => {
		expect(() => rotateNoteKeyRing(ring(1), new Uint8Array(16))).toThrow();
		expect(() => rotateNoteKeyRing(new Uint8Array(5), keys.generateNoteKey())).toThrow();
	});

	it('has one more key with every rotation, up to the most it keeps', () => {
		expect(noteKeysAtGeneration(0)).toBe(1);
		expect(noteKeysAtGeneration(1)).toBe(2);
		expect(noteKeysAtGeneration(MAX_NOTE_KEYS - 1)).toBe(MAX_NOTE_KEYS);
		expect(noteKeysAtGeneration(100)).toBe(MAX_NOTE_KEYS);
	});
});

describe('encrypting with note keys', () => {
	it('encrypts with the current key, and decrypts with any of the ring', () => {
		const old = ring(1);
		const encryptedBefore = keys.encryptWithNoteKey('before', old);
		const rotated = rotateNoteKeyRing(old, keys.generateNoteKey());
		const encryptedAfter = keys.encryptWithNoteKey('after', rotated);

		const before = keys.decryptWithNoteKey(encryptedBefore, rotated);
		expect(new TextDecoder().decode(before.plaintext)).toBe('before');
		expect(before.keyIndex).toBe(1);

		const after = keys.decryptWithNoteKey(encryptedAfter, rotated);
		expect(new TextDecoder().decode(after.plaintext)).toBe('after');
		expect(after.keyIndex).toBe(0);

		// What's encrypted after rotating can't be read with the old key alone.
		expect(() => keys.decryptWithNoteKey(encryptedAfter, old)).toThrow();
	});

	it('is the same as before key rings, for a ring of one key', () => {
		const key = keys.generateNoteKey();
		const encrypted = keys.encryptWithNoteKey('text', key);
		const nonce = encrypted.subarray(0, 24);
		const plaintext = sodium.crypto_secretbox_open_easy(encrypted.subarray(24), nonce, key);
		expect(new TextDecoder().decode(plaintext)).toBe('text');
	});

	it('fails with keys that don’t fit, and with changed or short data', () => {
		const encrypted = keys.encryptWithNoteKey('text', ring(1));
		expect(() => keys.decryptWithNoteKey(encrypted, ring(3))).toThrow();
		const changed = encrypted.slice();
		changed[30] ^= 1;
		expect(() => keys.decryptWithNoteKey(changed, ring(1))).toThrow();
		expect(() => keys.decryptWithNoteKey(new Uint8Array(39), ring(1))).toThrow();
	});

	it('re-encrypts with the current key only what needs it', () => {
		const old = ring(1);
		const rotated = rotateNoteKeyRing(old, keys.generateNoteKey());
		const current = keys.encryptWithNoteKey('current', rotated);
		expect(keys.reencryptWithNoteKey(current, rotated)).toBe(current);

		const stale = keys.encryptWithNoteKey('stale', old);
		const reencrypted = keys.reencryptWithNoteKey(stale, rotated);
		expect(reencrypted).not.toBe(stale);
		const decrypted = keys.decryptWithNoteKey(reencrypted, rotated);
		expect(decrypted.keyIndex).toBe(0);
		expect(new TextDecoder().decode(decrypted.plaintext)).toBe('stale');
	});

	it('works with destructured functions, as callers use them', () => {
		const { encryptWithNoteKey, reencryptWithNoteKey } = keys;
		const key = ring(1);
		const encrypted = encryptWithNoteKey('x', key);
		expect(reencryptWithNoteKey(encrypted, key)).toBe(encrypted);
	});
});
