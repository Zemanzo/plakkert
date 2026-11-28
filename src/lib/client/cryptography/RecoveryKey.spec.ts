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

describe('generateRecoveryKey', () => {
	it('makes 8 groups of 4 characters that are easy to read back', () => {
		const key = generateRecoveryKey();
		expect(key).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
	});

	it('makes a different one every time', () => {
		expect(generateRecoveryKey()).not.toBe(generateRecoveryKey());
	});
});

describe('parseRecoveryKey', () => {
	it('reads back the 20 random bytes of a key', () => {
		const key = generateRecoveryKey();
		const secret = parseRecoveryKey(key);
		expect(secret).toHaveLength(20);
		expect(parseRecoveryKey(key)).toEqual(secret);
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
	});
});

describe('sealWithRecoveryKey', () => {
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
