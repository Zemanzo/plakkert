import { describe, expect, it } from 'vitest';
import { parseRecoveryProof, parseRecoveryReset, parseRecoverySetup } from './recovery';

const authKey = 'cmVjb3ZlcnkgYXV0aCBrZXkgb2YgMzIgYnl0ZXMuLi4=';
const publicKey = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
const newRecoveryKey = {
	recoveryAuthKey: 'bmV3IHJlY292ZXJ5IGF1dGgga2V5IG9mIDMyIGJ5dGU=',
	privateKey: 'ZW5jcnlwdGVkIHdpdGggdGhlIHJlY292ZXJ5IGtleQ==',
	nonce: 'bm9uY2Vub25jZW5v'
};

describe('parseRecoverySetup', () => {
	const valid = { currentAuthKey: 'Y3VycmVudCBhdXRoIGtleQ==', publicKey, ...newRecoveryKey };

	it('accepts a complete setup, and nothing else that was sent', () => {
		expect(parseRecoverySetup(valid)).toEqual(valid);
		expect(parseRecoverySetup({ ...valid, userId: 'someone else' })).toEqual(valid);
	});

	it('needs the current password’s auth key, unlike a session alone', () => {
		expect(parseRecoverySetup({ ...valid, currentAuthKey: undefined })).toHaveProperty('problem');
		expect(parseRecoverySetup({ ...valid, currentAuthKey: '' })).toHaveProperty('problem');
	});

	it('needs the public key of the private key it holds, which must be the account’s', () => {
		expect(parseRecoverySetup({ ...valid, publicKey: undefined })).toHaveProperty('problem');
		expect(parseRecoverySetup({ ...valid, publicKey: 'not a key' })).toHaveProperty('problem');
	});

	it('requires the recovery key’s fields as base64', () => {
		expect(parseRecoverySetup({ ...valid, recoveryAuthKey: 'not base64!' })).toHaveProperty(
			'problem'
		);
		expect(parseRecoverySetup({ ...valid, privateKey: '' })).toHaveProperty('problem');
		expect(parseRecoverySetup({ ...valid, nonce: 12 })).toHaveProperty('problem');
		expect(parseRecoverySetup({ ...valid, privateKey: 'A'.repeat(1025) })).toHaveProperty(
			'problem'
		);
	});

	it('refuses anything that isn’t an object', () => {
		expect(parseRecoverySetup(null)).toHaveProperty('problem');
		expect(parseRecoverySetup([])).toHaveProperty('problem');
	});
});

describe('parseRecoveryProof', () => {
	it('reads the username like the login does', () => {
		expect(parseRecoveryProof({ username: '  Alice ', recoveryAuthKey: authKey })).toEqual({
			username: 'alice',
			recoveryAuthKey: authKey
		});
	});

	it('needs a username and the recovery key’s auth key', () => {
		expect(parseRecoveryProof({ recoveryAuthKey: authKey })).toHaveProperty('problem');
		expect(parseRecoveryProof({ username: ' ', recoveryAuthKey: authKey })).toHaveProperty(
			'problem'
		);
		expect(
			parseRecoveryProof({ username: 'a'.repeat(257), recoveryAuthKey: authKey })
		).toHaveProperty('problem');
		expect(parseRecoveryProof({ username: 'alice' })).toHaveProperty('problem');
		expect(
			parseRecoveryProof({ username: 'alice', recoveryAuthKey: 'x'.repeat(129) })
		).toHaveProperty('problem');
	});
});

describe('parseRecoveryReset', () => {
	const valid = {
		username: 'alice',
		recoveryAuthKey: authKey,
		newAuthKey: 'bmV3IGF1dGgga2V5IG9mIDMyIGJ5dGVzIGxvbmcuLi4=',
		privateKey: 'ZW5jcnlwdGVkIHByaXZhdGUga2V5',
		salt: 'c2FsdHNhbHRzYWx0c2FsdA==',
		nonce: 'bm9uY2Vub25jZW5v',
		kdfIterations: 600_000,
		publicKey,
		newRecoveryKey
	};

	it('accepts a complete reset', () => {
		expect(parseRecoveryReset(valid)).toEqual({ ...valid, upgrade: null });
	});

	it('needs the public key of the private key, with an upgrade its new one', () => {
		expect(parseRecoveryReset({ ...valid, publicKey: undefined })).toHaveProperty('problem');
		const upgrade = {
			publicKey: Buffer.from([2, ...new Uint8Array(1216)]).toString('base64'),
			legacyPublicKey: publicKey
		};
		expect(parseRecoveryReset({ ...valid, upgrade })).toHaveProperty('problem');
	});

	it('takes an upgrade to an X-Wing key pair along, for accounts from before X-Wing', () => {
		const upgrade = {
			publicKey: Buffer.from([2, ...new Uint8Array(1216)]).toString('base64'),
			legacyPublicKey: Buffer.from(new Uint8Array(32)).toString('base64')
		};
		const withUpgrade = { ...valid, publicKey: upgrade.publicKey, upgrade };
		expect(parseRecoveryReset(withUpgrade)).toEqual(withUpgrade);
		expect(parseRecoveryReset({ ...valid, upgrade: null })).toEqual({ ...valid, upgrade: null });
		expect(
			parseRecoveryReset({ ...valid, upgrade: { ...upgrade, publicKey: upgrade.legacyPublicKey } })
		).toHaveProperty('problem');
		expect(parseRecoveryReset({ ...valid, upgrade: 'yes' })).toHaveProperty('problem');
	});

	it('needs the new password’s keys, as for a password change', () => {
		expect(parseRecoveryReset({ ...valid, newAuthKey: '' })).toHaveProperty('problem');
		expect(parseRecoveryReset({ ...valid, salt: 'not base64!' })).toHaveProperty('problem');
		expect(parseRecoveryReset({ ...valid, kdfIterations: 1000 })).toHaveProperty('problem');
	});

	it('needs a new recovery key, as the old one has been typed in', () => {
		expect(parseRecoveryReset({ ...valid, newRecoveryKey: undefined })).toHaveProperty('problem');
		expect(
			parseRecoveryReset({ ...valid, newRecoveryKey: { ...newRecoveryKey, nonce: '' } })
		).toHaveProperty('problem');
	});
});
