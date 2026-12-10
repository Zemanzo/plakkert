import { describe, expect, it } from 'vitest';
import { decodeKey } from './PrivateKey';
import {
	deriveRecoveryKeys,
	generateRecoveryKey,
	openWithRecoveryKey,
	parseRecoveryKey,
	sealWithRecoveryKey
} from './RecoveryKey';

const privateKey = crypto.getRandomValues(new Uint8Array(32));

async function open(sealed: { privateKey: string; nonce: string }, recoveryKey: string) {
	const { encryptionKey } = await deriveRecoveryKeys(parseRecoveryKey(recoveryKey)!);
	return openWithRecoveryKey(decodeKey(sealed.privateKey), decodeKey(sealed.nonce), encryptionKey);
}

/** A recovery key as they were made before they were 256 bits: 160 bits, in 8 groups of 4. */
function legacyRecoveryKey(secret = crypto.getRandomValues(new Uint8Array(20))) {
	const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
	let bits = '';
	for (const byte of secret) bits += byte.toString(2).padStart(8, '0');
	const text = bits
		.match(/.{5}/g)!
		.map((chunk) => alphabet[parseInt(chunk, 2)])
		.join('');
	return { key: text.match(/.{4}/g)!.join('-'), secret };
}

describe('generateRecoveryKey', () => {
	it('makes 13 groups of 4 characters that are easy to read back', () => {
		const key = generateRecoveryKey();
		expect(key).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){12}$/);
	});

	it('holds 256 random bits, so it can’t be guessed even with a quantum computer', () => {
		expect(parseRecoveryKey(generateRecoveryKey())).toHaveLength(32);
	});

	it('pads the last character with zeros', () => {
		// 256 bits leave 1 bit for the last character: it can only be 0 or G (16).
		const lastCharacters = new Set(Array.from({ length: 64 }, () => generateRecoveryKey().at(-1)));
		expect([...lastCharacters].every((character) => character === '0' || character === 'G')).toBe(
			true
		);
	});

	it('makes a different one every time', () => {
		expect(generateRecoveryKey()).not.toBe(generateRecoveryKey());
	});
});

describe('parseRecoveryKey', () => {
	it('reads back the 32 random bytes of a key', () => {
		const key = generateRecoveryKey();
		const secret = parseRecoveryKey(key);
		expect(secret).toHaveLength(32);
		expect(parseRecoveryKey(key)).toEqual(secret);
	});

	it('reads back exactly the bytes that were encoded, also at the edges', () => {
		for (const fill of [0x00, 0xff, 0x80, 0x01]) {
			const { key } = legacyRecoveryKey(new Uint8Array(20).fill(fill));
			expect(parseRecoveryKey(key)).toEqual(new Uint8Array(20).fill(fill));
		}
		const key = generateRecoveryKey();
		const secret = parseRecoveryKey(key)!;
		// Encoding it again gives the same key, so nothing was lost or added.
		let bits = '';
		for (const byte of secret) bits += byte.toString(2).padStart(8, '0');
		bits = bits.padEnd(260, '0');
		const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
		const text = bits
			.match(/.{5}/g)!
			.map((chunk) => alphabet[parseInt(chunk, 2)])
			.join('');
		expect(text.match(/.{4}/g)!.join('-')).toBe(key);
	});

	it('still reads the 160-bit keys made before', () => {
		const { key, secret } = legacyRecoveryKey();
		expect(parseRecoveryKey(key)).toEqual(secret);
		expect(parseRecoveryKey(key.toLowerCase().replace(/-/g, ' '))).toEqual(secret);
	});

	it('is forgiving about how the key is typed', () => {
		const key = generateRecoveryKey();
		const secret = parseRecoveryKey(key);
		expect(parseRecoveryKey(key.toLowerCase())).toEqual(secret);
		expect(parseRecoveryKey(key.replace(/-/g, ''))).toEqual(secret);
		expect(parseRecoveryKey(`  ${key.replace(/-/g, ' ')} `)).toEqual(secret);
		expect(parseRecoveryKey(key.replace(/0/g, 'O').replace(/1/g, 'l'))).toEqual(secret);
	});

	it('refuses what can’t be a recovery key', () => {
		const key = generateRecoveryKey();
		expect(parseRecoveryKey('')).toBeNull();
		expect(parseRecoveryKey(key.slice(0, -1))).toBeNull();
		expect(parseRecoveryKey(key + 'A')).toBeNull();
		expect(parseRecoveryKey('U' + key.slice(1))).toBeNull();
		expect(parseRecoveryKey('my old password')).toBeNull();
		// Between the two lengths, or the legacy length plus one.
		expect(parseRecoveryKey('A'.repeat(40))).toBeNull();
		expect(parseRecoveryKey('A'.repeat(33))).toBeNull();
	});

	it('refuses a last character whose padding isn’t zeros, as that’s a typo', () => {
		const key = generateRecoveryKey();
		const withPadding = key.slice(0, -1) + (key.at(-1) === '0' ? '1' : 'H');
		expect(parseRecoveryKey(withPadding)).toBeNull();
	});
});

describe('sealWithRecoveryKey', () => {
	it('works with 160-bit keys made before, and with every kind of private key', async () => {
		const { key } = legacyRecoveryKey();
		for (const length of [32, 33, 65]) {
			const anyKey = crypto.getRandomValues(new Uint8Array(length));
			await expect(open(await sealWithRecoveryKey(anyKey, key), key)).resolves.toEqual(anyKey);
		}
	});

	it('round-trips with the right recovery key', async () => {
		const key = generateRecoveryKey();
		const sealed = await sealWithRecoveryKey(privateKey, key);

		expect(decodeKey(sealed.privateKey)).not.toEqual(privateKey);
		await expect(open(sealed, key)).resolves.toEqual(privateKey);
		await expect(open(sealed, key.toLowerCase())).resolves.toEqual(privateKey);
	});

	it('rejects another recovery key', async () => {
		const sealed = await sealWithRecoveryKey(privateKey, generateRecoveryKey());
		await expect(open(sealed, generateRecoveryKey())).rejects.toThrow();
	});

	it('gives the server the auth key of that recovery key, and only that one', async () => {
		const key = generateRecoveryKey();
		const sealed = await sealWithRecoveryKey(privateKey, key);
		const { authKey } = await deriveRecoveryKeys(parseRecoveryKey(key)!);

		expect(sealed.recoveryAuthKey).toBe(authKey);
		expect(decodeKey(authKey)).toHaveLength(32);
		const other = await sealWithRecoveryKey(privateKey, generateRecoveryKey());
		expect(other.recoveryAuthKey).not.toBe(authKey);
	});
});
