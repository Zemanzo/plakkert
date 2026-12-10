import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	addRecoveryKey,
	addSession,
	b64,
	createUser,
	db,
	grantsOf,
	hashOf,
	keys,
	recoveryKeyOf,
	storedUser,
	type TestUser
} from './testing/fixtures';
import { account, oauthClients } from './db/schema';
import { upgradeAccountKeys, type AccountKeyUpgrade } from './keyUpgrade';
import { applyKeyPairUpgrade } from './keys';
import { sha256 } from './mcp/crypto';
import { DEFAULT_MCP_PERMISSIONS } from '#lib/mcp.js';
import { approve, setMcpEnabled, type AuthorizeRequest, type GrantAccess } from './mcp/oauth';
import { changePassword, type PasswordChange } from './password';
import { resetWithRecoveryKey, setRecoveryKey, type RecoveryReset } from './recovery';

// What a device sends for the account's keys as it knows them: a new password, a recovery key, an
// MCP grant. Another device may have upgraded the keys meanwhile, or changed the password, also
// while the server was checking the auth key: then nothing may change, or the user loses access.

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

/** Runs once while the next auth key is being checked, as if another request landed then. */
const meanwhile = vi.hoisted(() => ({ run: null as null | (() => void) }));

vi.mock('./auth', () => ({
	auth: {
		$context: Promise.resolve({
			password: {
				hash: async (password: string) => `hash:${password}`,
				verify: async ({ hash, password }: { hash: string; password: string }) => {
					const run = meanwhile.run;
					meanwhile.run = null;
					run?.();
					return hash === `hash:${password}`;
				}
			}
		})
	}
}));

beforeEach(() => {
	meanwhile.run = null;
});

/** Another device upgrades the account to an X-Wing key pair, as `keyUpgrade.ts` does. */
function upgradeElsewhere(owner: TestUser) {
	const upgraded = keys.upgradeKeyPair(owner.privateKey);
	db.transaction((tx) =>
		applyKeyPairUpgrade(tx, owner.id, {
			publicKey: b64(upgraded.publicKey),
			legacyPublicKey: b64(upgraded.legacyPublicKey)
		})
	);
	return upgraded;
}

/** Another device changes the password. */
const changePasswordElsewhere = (owner: TestUser, authKey: string) =>
	db
		.update(account)
		.set({ password: hashOf(authKey) })
		.where(eq(account.userId, owner.id))
		.run();

const encrypted = {
	privateKey: 'ZW5jcnlwdGVkIGFnYWlu',
	salt: 'bmV3IHNhbHQ=',
	nonce: 'bmV3IG5vbmNl',
	kdfIterations: 600_000
};

const sealedRecoveryKey = {
	recoveryAuthKey: 'bmV3IHJlY292ZXJ5IGF1dGgga2V5IG9mIDMyIGJ5dGU=',
	privateKey: 'c2VhbGVkIHdpdGggdGhlIHJlY292ZXJ5IGtleQ==',
	nonce: 'bm9uY2Vub25jZW5v'
};

describe('changePassword', () => {
	const changeOf = (owner: TestUser, publicKey: Uint8Array): PasswordChange => ({
		currentAuthKey: owner.authKey,
		newAuthKey: 'the new auth key',
		publicKey: b64(publicKey),
		...encrypted
	});

	it('takes a private key of the account’s keys', async () => {
		const alice = createUser('xwing');
		const result = await changePassword(
			alice.id,
			addSession(alice),
			changeOf(alice, alice.publicKey)
		);
		expect(result).toEqual({ status: 200 });
		expect(storedUser(alice.id).privateKey).toBe(encrypted.privateKey);
	});

	it('refuses the private key from before another device upgraded the keys', async () => {
		const alice = createUser('x25519');
		upgradeElsewhere(alice);
		const before = storedUser(alice.id);

		const result = await changePassword(
			alice.id,
			addSession(alice),
			changeOf(alice, alice.publicKey)
		);
		expect(result).toMatchObject({ status: 409, body: { code: 'KEYS_CHANGED' } });
		expect(storedUser(alice.id).privateKey).toBe(before.privateKey);
		expect(db.select().from(account).where(eq(account.userId, alice.id)).get()!.password).toBe(
			hashOf(alice.authKey)
		);
	});

	it('refuses it too when the keys were upgraded while the password was checked', async () => {
		const alice = createUser('x25519');
		meanwhile.run = () => upgradeElsewhere(alice);
		const result = await changePassword(
			alice.id,
			addSession(alice),
			changeOf(alice, alice.publicKey)
		);
		expect(result).toMatchObject({ status: 409, body: { code: 'KEYS_CHANGED' } });
	});
});

describe('upgradeAccountKeys', () => {
	it('changes nothing when the password was changed while it was checked', async () => {
		const alice = createUser('x25519');
		const upgraded = keys.upgradeKeyPair(alice.privateKey);
		const upgrade: AccountKeyUpgrade = {
			currentAuthKey: alice.authKey,
			publicKey: b64(upgraded.publicKey),
			legacyPublicKey: b64(upgraded.legacyPublicKey),
			...encrypted,
			recoveryKey: null
		};
		// The new private key is encrypted with the old password, which wouldn't decrypt it anymore.
		meanwhile.run = () => changePasswordElsewhere(alice, 'the new auth key');

		const result = await upgradeAccountKeys(alice.id, addSession(alice), upgrade);
		expect(result).toMatchObject({ status: 409, body: { code: 'PASSWORD_CHANGED' } });
		expect(storedUser(alice.id)).toMatchObject({
			publicKey: b64(alice.publicKey),
			privateKey: 'ZW5jcnlwdGVkIHByaXZhdGUga2V5'
		});
	});
});

describe('setRecoveryKey', () => {
	it('takes a recovery key of the account’s keys', async () => {
		const alice = createUser('xwing');
		const setup = {
			currentAuthKey: alice.authKey,
			publicKey: b64(alice.publicKey),
			...sealedRecoveryKey
		};
		expect(await setRecoveryKey(alice.id, setup)).toEqual({ status: 200 });
		expect(recoveryKeyOf(alice.id)!.authKeyHash).toBe(sha256(sealedRecoveryKey.recoveryAuthKey));
	});

	it('refuses one that unlocks the private key from before another device upgraded the keys', async () => {
		const alice = createUser('x25519');
		addRecoveryKey(alice, 'the upgrade’s recovery key');
		upgradeElsewhere(alice);
		const setup = {
			currentAuthKey: alice.authKey,
			publicKey: b64(alice.publicKey),
			...sealedRecoveryKey
		};

		expect(await setRecoveryKey(alice.id, setup)).toMatchObject({
			status: 409,
			body: { code: 'KEYS_CHANGED' }
		});
		expect(recoveryKeyOf(alice.id)!.authKeyHash).toBe('the upgrade’s recovery key');
	});
});

describe('resetWithRecoveryKey', () => {
	const recoveryAuthKey = 'b2xkIHJlY292ZXJ5IGF1dGgga2V5IG9mIDMyIGJ5dGU=';
	const resetOf = (owner: TestUser, publicKey: Uint8Array): RecoveryReset => ({
		username: owner.username,
		recoveryAuthKey,
		newAuthKey: 'the new auth key',
		publicKey: b64(publicKey),
		...encrypted,
		newRecoveryKey: sealedRecoveryKey,
		upgrade: null
	});

	it('refuses a private key that isn’t of the account’s keys, changing nothing', async () => {
		const alice = createUser('xwing');
		addRecoveryKey(alice, sha256(recoveryAuthKey));
		const other = keys.generateKeyPair().publicKey;

		expect(await resetWithRecoveryKey(resetOf(alice, other))).toMatchObject({
			status: 409,
			body: { code: 'KEYS_CHANGED' }
		});
		expect(recoveryKeyOf(alice.id)!.authKeyHash).toBe(sha256(recoveryAuthKey));
		expect(await resetWithRecoveryKey(resetOf(alice, alice.publicKey))).toEqual({ status: 200 });
	});
});

describe('approve', () => {
	function requestFor(): AuthorizeRequest {
		const clientId = `client-${crypto.randomUUID()}`;
		db.insert(oauthClients)
			.values({ id: clientId, name: 'An app', redirectUris: '[]', createdAt: new Date() })
			.run();
		return {
			clientId,
			clientName: 'An app',
			redirectUri: 'https://app.example.com/callback',
			codeChallenge: 'A'.repeat(43),
			scope: 'notes',
			resource: 'https://notes.example.com/mcp',
			state: null
		};
	}
	const access: GrantAccess = { permissions: DEFAULT_MCP_PERMISSIONS, tagFilter: null };
	const wrappedKey = new Uint8Array(24 + 33 + 16);

	it('makes a grant for the account’s keys', () => {
		const alice = createUser('xwing');
		setMcpEnabled(alice.id, true);
		const approval = approve(
			alice.id,
			requestFor(),
			wrappedKey,
			b64(alice.publicKey),
			'A'.repeat(43),
			access
		);
		expect(approval).toMatchObject({ ok: true });
		expect(grantsOf(alice.id)).toHaveLength(1);
	});

	it('refuses to wrap the private key from before another device upgraded the keys', () => {
		const alice = createUser('x25519');
		setMcpEnabled(alice.id, true);
		upgradeElsewhere(alice);
		const approval = approve(
			alice.id,
			requestFor(),
			wrappedKey,
			b64(alice.publicKey),
			'A'.repeat(43),
			access
		);
		expect(approval).toMatchObject({ ok: false });
		expect(grantsOf(alice.id)).toHaveLength(0);
	});
});
