import _sodium from 'libsodium-wrappers';
import { describe, expect, it } from 'vitest';
import { WRAP_KEY_CONTEXT } from '#lib/mcp.js';
import {
	decryptNoteData,
	decryptNoteKey,
	decryptTags,
	encryptForUser,
	encryptNote
} from '#lib/client/serialization/Serialize.js';
import { keysWith, loadSodium, rotateNoteKeyRing } from '#lib/keys.js';
import {
	loadNoteCrypto,
	parseSecretToken,
	randomToken,
	sameHash,
	sha256,
	unwrapPrivateKey
} from './crypto';

/** Encrypts a private key like the app does for a grant (`src/lib/client/mcp/Grant.ts`). */
async function wrap(privateKey: Uint8Array, secret: Uint8Array) {
	await _sodium.ready;
	const s = _sodium;
	const key = s.crypto_generichash(s.crypto_secretbox_KEYBYTES, WRAP_KEY_CONTEXT, secret);
	const nonce = s.randombytes_buf(s.crypto_secretbox_NONCEBYTES);
	return new Uint8Array([...nonce, ...s.crypto_secretbox_easy(privateKey, nonce, key)]);
}

describe('grant keys', () => {
	it('can be any kind of private key, and must be the user’s current one', async () => {
		const keys = keysWith(await loadSodium());
		const secret = _sodium.randombytes_buf(32);
		const fresh = keys.generateKeyPair();
		expect(
			await unwrapPrivateKey(await wrap(fresh.privateKey, secret), secret, fresh.publicKey)
		).toEqual(fresh.privateKey);

		const old = _sodium.crypto_box_keypair();
		const upgraded = keys.upgradeKeyPair(old.privateKey);
		const wrappedUpgraded = await wrap(upgraded.privateKey, secret);
		expect(await unwrapPrivateKey(wrappedUpgraded, secret, upgraded.publicKey)).toEqual(
			upgraded.privateKey
		);
		// A grant from before the account was upgraded holds the X25519 key, which no longer fits.
		const wrappedOld = await wrap(old.privateKey, secret);
		expect(await unwrapPrivateKey(wrappedOld, secret, upgraded.publicKey)).toBeNull();
		// Nor does something that isn't a private key at all.
		const wrappedJunk = await wrap(new Uint8Array(40), secret);
		expect(await unwrapPrivateKey(wrappedJunk, secret, upgraded.publicKey)).toBeNull();
	});

	it('can only be unwrapped with the grant’s secret, and must be the user’s', async () => {
		await _sodium.ready;
		const user = _sodium.crypto_box_keypair();
		const other = _sodium.crypto_box_keypair();
		const secret = _sodium.randombytes_buf(32);
		const wrapped = await wrap(user.privateKey, secret);

		expect(await unwrapPrivateKey(wrapped, secret, user.publicKey)).toEqual(user.privateKey);
		expect(await unwrapPrivateKey(wrapped, _sodium.randombytes_buf(32), user.publicKey)).toBeNull();
		// Someone else's key, even when it decrypts, isn't accepted for this user.
		const wrappedOther = await wrap(other.privateKey, secret);
		expect(await unwrapPrivateKey(wrappedOther, secret, user.publicKey)).toBeNull();
		expect(await unwrapPrivateKey(new Uint8Array(10), secret, user.publicKey)).toBeNull();
	});
});

describe('note encryption', () => {
	it('is the app’s, both ways, so the app can read what MCP clients write', async () => {
		const crypto = await loadNoteCrypto();
		const user = keysWith(await loadSodium()).generateKeyPair();
		const noteKey = crypto.newNoteKey();

		const sealed = crypto.sealNoteKey(noteKey, user.publicKey);
		expect(await decryptNoteKey(sealed, user.privateKey)).toEqual(noteKey);
		expect(crypto.openNoteKey(sealed, user.privateKey)).toEqual(noteKey);

		const data = { content: '<p>Hi</p>', meta: { color: 'red' } };
		expect(await decryptNoteData(crypto.encryptJson(data, noteKey), noteKey)).toEqual(data);
		const { encryptedData } = await encryptNote(data, noteKey);
		expect(crypto.decryptJson(encryptedData, noteKey)).toEqual(data);

		const tags = { Work: 1, $archived: 2 };
		expect(await decryptTags(crypto.encryptJson(tags, noteKey), noteKey)).toEqual(tags);

		const filter = await encryptForUser(['Work'], user.publicKey);
		expect(crypto.openForUser(filter, user.privateKey)).toEqual(['Work']);
	});

	it('reads what was encrypted before the note’s key was rotated, and writes with the new key', async () => {
		const crypto = await loadNoteCrypto();
		const oldRing = crypto.newNoteKey();
		const before = crypto.encryptJson({ content: 'before' }, oldRing);
		const ring = rotateNoteKeyRing(oldRing, crypto.newNoteKey());

		expect(crypto.decryptJson(before, ring)).toEqual({ content: 'before' });
		const after = crypto.encryptJson({ content: 'after' }, ring);
		expect(() => crypto.decryptJson(after, oldRing)).toThrow();
		expect(await decryptNoteData(after, ring)).toEqual({ content: 'after' });
	});

	it('still opens note keys of accounts from before X-Wing, and of those upgraded since', async () => {
		const crypto = await loadNoteCrypto();
		const keys = keysWith(await loadSodium());
		const old = _sodium.crypto_box_keypair();
		const noteKey = crypto.newNoteKey();
		const sealed = crypto.sealNoteKey(noteKey, old.publicKey);
		expect(crypto.openNoteKey(sealed, old.privateKey)).toEqual(noteKey);
		expect(crypto.openNoteKey(sealed, keys.upgradeKeyPair(old.privateKey).privateKey)).toEqual(
			noteKey
		);
		expect(() => crypto.openNoteKey(sealed, keys.generateKeyPair().privateKey)).toThrow();
	});

	it('refuses to open a note key that isn’t a key ring', async () => {
		const crypto = await loadNoteCrypto();
		const user = keysWith(await loadSodium()).generateKeyPair();
		const sealed = crypto.sealNoteKey(new Uint8Array(20), user.publicKey);
		expect(() => crypto.openNoteKey(sealed, user.privateKey)).toThrow();
	});
});

describe('tokens', () => {
	it('are an id and a 32-byte secret', () => {
		const token = `${randomToken(16)}.${randomToken(32)}`;
		const parsed = parseSecretToken(token);
		expect(parsed?.id).toBe(token.split('.')[0]);
		expect(parsed?.secret).toHaveLength(32);
		expect(parseSecretToken(`${token}x`)).toBeNull();
		expect(parseSecretToken('a.b')).toBeNull();
		expect(parseSecretToken(`${randomToken(16)}.${randomToken(32)}.x`)).toBeNull();
	});

	it('are compared by hash', () => {
		expect(sameHash(sha256('a'), sha256('a'))).toBe(true);
		expect(sameHash(sha256('a'), sha256('b'))).toBe(false);
		expect(sameHash(sha256('a'), 'short')).toBe(false);
	});
});
