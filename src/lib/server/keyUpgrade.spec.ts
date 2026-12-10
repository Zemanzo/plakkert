import { describe, expect, it, vi } from 'vitest';
import {
	addGrant,
	addRecoveryKey,
	addSession,
	b64,
	createNote,
	createUser,
	grantsOf,
	keys,
	openFor,
	recoveryKeyOf,
	sessionsOf,
	storedAccess,
	storedUser,
	sodium,
	type TestUser
} from './testing/fixtures';
import { parseAccountKeyUpgrade, upgradeAccountKeys, type AccountKeyUpgrade } from './keyUpgrade';
import { keyUpkeep } from './keys';
import { sha256 } from './mcp/crypto';
import { parseRecoveryReset, resetWithRecoveryKey } from './recovery';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));
vi.mock('./auth', () => ({
	auth: {
		$context: Promise.resolve({
			password: {
				hash: async (password: string) => `hash:${password}`,
				verify: async ({ hash, password }: { hash: string; password: string }) =>
					hash === `hash:${password}`
			}
		})
	}
}));

const newRecoveryKey = {
	recoveryAuthKey: 'bmV3IHJlY292ZXJ5IGF1dGgga2V5IG9mIDMyIGJ5dGU=',
	privateKey: 'bmV3IHByaXZhdGUga2V5',
	nonce: 'bmV3IG5vbmNl'
};

/** What the app sends to upgrade an account from before X-Wing, as `Account.ts` does. */
function upgradeOf(owner: TestUser, overrides: Partial<AccountKeyUpgrade> = {}) {
	const upgraded = keys.upgradeKeyPair(owner.privateKey);
	return {
		upgraded,
		upgrade: {
			currentAuthKey: owner.authKey,
			publicKey: b64(upgraded.publicKey),
			legacyPublicKey: b64(upgraded.legacyPublicKey),
			privateKey: 'dXBncmFkZWQgcHJpdmF0ZSBrZXk=',
			salt: 'bmV3IHNhbHQ=',
			nonce: 'bmV3IG5vbmNl',
			kdfIterations: 600_000,
			recoveryKey: null,
			...overrides
		} satisfies AccountKeyUpgrade
	};
}

describe('parseAccountKeyUpgrade', () => {
	const alice = createUser('x25519');
	const { upgrade } = upgradeOf(alice);

	it('takes the new keys, the private key encrypted with the password, and a recovery key', () => {
		expect(parseAccountKeyUpgrade(upgrade)).toEqual(upgrade);
		expect(parseAccountKeyUpgrade({ ...upgrade, recoveryKey: newRecoveryKey })).toEqual({
			...upgrade,
			recoveryKey: newRecoveryKey
		});
		const withoutRecoveryKey: Record<string, unknown> = { ...upgrade };
		delete withoutRecoveryKey.recoveryKey;
		expect(parseAccountKeyUpgrade(withoutRecoveryKey)).toEqual(upgrade);
	});

	it('needs the current password, and keys of the right kinds', () => {
		for (const change of [
			{ currentAuthKey: undefined },
			{ publicKey: upgrade.legacyPublicKey },
			{ legacyPublicKey: upgrade.publicKey },
			{ privateKey: 'not base64!' },
			{ kdfIterations: 10 },
			{ recoveryKey: { ...newRecoveryKey, nonce: '' } }
		]) {
			expect(
				parseAccountKeyUpgrade({ ...upgrade, ...change }),
				JSON.stringify(change)
			).toHaveProperty('problem');
		}
		expect(parseAccountKeyUpgrade(null)).toHaveProperty('problem');
	});
});

describe('upgradeAccountKeys', () => {
	it('replaces the keys all at once, drops MCP grants, and ends other sessions', async () => {
		const alice = createUser('x25519');
		const note = createNote(alice);
		addGrant(alice);
		const current = addSession(alice);
		addSession(alice);
		const { upgrade, upgraded } = upgradeOf(alice);

		expect(await upgradeAccountKeys(alice.id, current, upgrade)).toEqual({
			status: 200,
			body: { appsDisconnected: 1 }
		});

		const stored = storedUser(alice.id);
		expect(stored).toMatchObject({
			publicKey: upgrade.publicKey,
			legacyPublicKey: b64(alice.publicKey),
			privateKey: upgrade.privateKey,
			salt: upgrade.salt,
			nonce: upgrade.nonce,
			kdfIterations: 600_000
		});
		expect(grantsOf(alice.id)).toHaveLength(0);
		expect(sessionsOf(alice.id).map((row) => row.id)).toEqual([current]);
		// What's still sealed with X25519 opens with the new private key, and is to be sealed again.
		const access = storedAccess(note.id, alice.id)!;
		expect(keys.open(Buffer.from(access.noteKey, 'base64'), upgraded.privateKey).message).toEqual(
			note.ring
		);
		expect(keyUpkeep(alice.id).reseal.map((item) => item.noteId)).toEqual([note.id]);
	});

	it('needs the current password', async () => {
		const alice = createUser('x25519');
		const { upgrade } = upgradeOf(alice, { currentAuthKey: 'a wrong auth key' });
		const result = await upgradeAccountKeys(alice.id, addSession(alice), upgrade);
		expect(result).toMatchObject({ status: 403, body: { code: 'INVALID_PASSWORD' } });
		expect(storedUser(alice.id).publicKey).toBe(b64(alice.publicKey));
	});

	it('replaces the recovery key, which has to come along when there is one', async () => {
		const alice = createUser('x25519');
		addRecoveryKey(alice);
		const session = addSession(alice);

		const without = await upgradeAccountKeys(alice.id, session, upgradeOf(alice).upgrade);
		expect(without).toMatchObject({ status: 409, body: { code: 'RECOVERY_KEY_REQUIRED' } });
		expect(storedUser(alice.id).publicKey).toBe(b64(alice.publicKey));

		const { upgrade } = upgradeOf(alice, { recoveryKey: newRecoveryKey });
		expect(await upgradeAccountKeys(alice.id, session, upgrade)).toMatchObject({ status: 200 });
		expect(recoveryKeyOf(alice.id)).toMatchObject({
			authKeyHash: sha256(newRecoveryKey.recoveryAuthKey),
			privateKey: newRecoveryKey.privateKey,
			nonce: newRecoveryKey.nonce
		});
	});

	it('refuses when another device upgraded the account meanwhile, changing nothing', async () => {
		const alice = createUser('x25519');
		const session = addSession(alice);
		const first = upgradeOf(alice);
		const second = upgradeOf(alice);
		expect(await upgradeAccountKeys(alice.id, session, first.upgrade)).toMatchObject({
			status: 200
		});
		addGrant(alice);

		const result = await upgradeAccountKeys(alice.id, session, second.upgrade);
		expect(result).toMatchObject({ status: 409, body: { code: 'KEYS_CHANGED' } });
		expect(storedUser(alice.id).publicKey).toBe(first.upgrade.publicKey);
		expect(grantsOf(alice.id)).toHaveLength(1);
	});

	it('refuses an X25519 key that isn’t the account’s', async () => {
		const alice = createUser('x25519');
		const { upgrade } = upgradeOf(alice, {
			legacyPublicKey: b64(sodium.crypto_box_keypair().publicKey)
		});
		const result = await upgradeAccountKeys(alice.id, addSession(alice), upgrade);
		expect(result.status).toBe(409);
	});
});

describe('resetWithRecoveryKey with an upgrade', () => {
	const recoveryAuthKey = 'b2xkIHJlY292ZXJ5IGF1dGgga2V5IG9mIDMyIGJ5dGU=';

	function resetOf(owner: TestUser, upgrade?: { publicKey: string; legacyPublicKey: string }) {
		return parseRecoveryReset({
			username: owner.username,
			recoveryAuthKey,
			newAuthKey: 'the new auth key',
			privateKey: 'cmVjb3ZlcmVkIHByaXZhdGUga2V5',
			salt: 'bmV3IHNhbHQ=',
			nonce: 'bmV3IG5vbmNl',
			kdfIterations: 600_000,
			publicKey: upgrade?.publicKey ?? b64(owner.publicKey),
			newRecoveryKey,
			upgrade
		});
	}

	it('upgrades the key pair along with the new password', async () => {
		const alice = createUser('x25519');
		addRecoveryKey(alice, sha256(recoveryAuthKey));
		addGrant(alice);
		const upgraded = keys.upgradeKeyPair(alice.privateKey);
		const reset = resetOf(alice, {
			publicKey: b64(upgraded.publicKey),
			legacyPublicKey: b64(upgraded.legacyPublicKey)
		});
		if ('problem' in reset) throw new Error(reset.problem);

		expect(await resetWithRecoveryKey(reset)).toEqual({ status: 200 });
		expect(storedUser(alice.id)).toMatchObject({
			publicKey: b64(upgraded.publicKey),
			legacyPublicKey: b64(alice.publicKey),
			privateKey: 'cmVjb3ZlcmVkIHByaXZhdGUga2V5'
		});
		expect(grantsOf(alice.id)).toHaveLength(0);
	});

	it('changes nothing, the recovery key included, when the keys were upgraded meanwhile', async () => {
		const alice = createUser('upgraded');
		addRecoveryKey(alice, sha256(recoveryAuthKey));
		const reset = resetOf(alice, {
			publicKey: b64(keys.generateKeyPair().publicKey),
			legacyPublicKey: b64(alice.legacyPublicKey!)
		});
		if ('problem' in reset) throw new Error(reset.problem);

		expect(await resetWithRecoveryKey(reset)).toMatchObject({
			status: 409,
			body: { code: 'KEYS_CHANGED' }
		});
		expect(recoveryKeyOf(alice.id)!.authKeyHash).toBe(sha256(recoveryAuthKey));
		expect(storedUser(alice.id).publicKey).toBe(b64(alice.publicKey));
	});

	it('works as before without one', async () => {
		const alice = createUser('xwing');
		addRecoveryKey(alice, sha256(recoveryAuthKey));
		const reset = resetOf(alice);
		if ('problem' in reset) throw new Error(reset.problem);
		expect(reset.upgrade).toBeNull();
		expect(await resetWithRecoveryKey(reset)).toEqual({ status: 200 });
		expect(storedUser(alice.id).publicKey).toBe(b64(alice.publicKey));
	});

	it('refuses an upgrade that isn’t one', () => {
		const alice = createUser('x25519');
		expect(
			resetOf(alice, { publicKey: b64(alice.publicKey), legacyPublicKey: b64(alice.publicKey) })
		).toHaveProperty('problem');
	});
});

describe('opening what was sealed before, after upgrading', () => {
	it('opens shares sealed to the old key while the share was on its way', () => {
		const bob = createUser('upgraded');
		const sealedBefore = b64(keys.seal(keys.generateNoteKey(), bob.legacyPublicKey!));
		expect(openFor(bob, sealedBefore).kind).toBe('x25519');
	});
});
