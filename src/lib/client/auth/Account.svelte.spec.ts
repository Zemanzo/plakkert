import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSodium } from '#lib/keys.js';
import { db } from '../Database';
import { decodeKey, encodeKey, encryptPrivateKey } from '../cryptography/PrivateKey';
import {
	deriveRecoveryKeys,
	openWithRecoveryKey,
	parseRecoveryKey
} from '../cryptography/RecoveryKey';
import { publicKeyOf } from '../serialization/Serialize';
import { defaultPreferences } from '../settings/Preferences';
import { syncEngine } from '../sync/Sync.svelte';
import { confirmRecoveryKeySaved, login, takeKeyUpgradeNotice } from './Account';
import type { ServerUser } from './AuthApi';
import { createRecoveryKey } from './Recovery';
import {
	clearUnlockedSession,
	getPendingRecoveryKey,
	getUnlockedSession,
	hasUnsavedRecoveryKey,
	storeUnlockedSession
} from './Session';

// Logging in to an account from before X-Wing upgrades its keys, and replaces its recovery key:
// what happens when that request, or its response, gets lost. And what a device that still has
// the keys from before another device upgraded them may do. Against a server faked in `fetch`.

// Only SvelteKit provides this, and the database is named after it.
vi.mock('$app/env/public', () => ({ PUBLIC_APP_NAME: 'plakkert-test' }));

const PASSWORD = 'correct horse battery staple';

afterEach(() => {
	syncEngine.stop();
	clearUnlockedSession();
	vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Route = (body: unknown) => Response | Promise<Response>;

/** Fakes the server: `routes` by method and path, and every request body that was sent. */
function fakeServer(routes: Record<string, Route>) {
	const bodies: Record<string, unknown[]> = {};
	vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
		const url = new URL(input, location.origin);
		const route = `${init.method ?? 'GET'} ${url.pathname}`;
		const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
		(bodies[route] ??= []).push(body);
		const handler = routes[route];
		if (!handler) return json({ message: `Not faked: ${route}` }, 500);
		return handler(body);
	});
	return bodies;
}

/** An account from before X-Wing, as the server has it, with its X25519 private key. */
async function accountFromBefore(password = PASSWORD) {
	const { privateKey, publicKey } = (await loadSodium()).crypto_box_keypair();
	const id = crypto.randomUUID();
	const user = await serverUserWith(id, privateKey, publicKey, password);
	return { user, privateKey };
}

async function serverUserWith(
	id: string,
	privateKey: Uint8Array,
	publicKey: Uint8Array,
	password = PASSWORD
): Promise<ServerUser> {
	const encrypted = await encryptPrivateKey(privateKey, password);
	return {
		id,
		username: `user-${id}`,
		email: `${id}@example.com`,
		publicKey: encodeKey(publicKey),
		privateKey: encodeKey(encrypted.encryptedKey),
		salt: encodeKey(encrypted.salt),
		nonce: encodeKey(encrypted.nonce),
		kdfIterations: encrypted.iterations
	};
}

/** What upgrading the keys sends, which the fake server stores as the real one would. */
interface UpgradeBody {
	publicKey: string;
	legacyPublicKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
	recoveryKey: { recoveryAuthKey: string; privateKey: string; nonce: string } | null;
}

/** The account as the fake server keeps it, with what it does when the keys are upgraded. */
function serverAccount(user: ServerUser) {
	const state = { user, recoveryKey: null as UpgradeBody['recoveryKey'] };
	const store = (body: unknown) => {
		const upgrade = body as UpgradeBody;
		const { publicKey, legacyPublicKey, privateKey, salt, nonce, kdfIterations } = upgrade;
		state.user = {
			...state.user,
			publicKey,
			legacyPublicKey,
			privateKey,
			salt,
			nonce,
			kdfIterations
		};
		state.recoveryKey = upgrade.recoveryKey;
	};
	const routes = (overrides: Record<string, Route> = {}): Record<string, Route> => ({
		'POST /api/auth/sign-in/username': () => json({ user: { id: user.id } }),
		'GET /api/user': () => json(state.user),
		// The user has a recovery key, which the upgrade replaces.
		'GET /api/user/recovery': () => json({ createdAt: 1 }),
		...overrides
	});
	return { state, store, routes };
}

/** The private key that a recovery key unlocks, as recovering with it would. */
async function unlockedBy(recoveryKey: string, sealed: NonNullable<UpgradeBody['recoveryKey']>) {
	const { encryptionKey } = await deriveRecoveryKeys(parseRecoveryKey(recoveryKey)!);
	return openWithRecoveryKey(decodeKey(sealed.privateKey), decodeKey(sealed.nonce), encryptionKey);
}

const offline = () => Promise.reject(new TypeError('Failed to fetch'));

describe('logging in to an account from before X-Wing', () => {
	it('shows the new recovery key when the upgrade went through but its response got lost', async () => {
		const { user } = await accountFromBefore();
		const server = serverAccount(user);
		fakeServer(
			server.routes({
				'POST /api/user/keys': (body) => {
					server.store(body);
					return offline();
				}
			})
		);

		const loggedIn = await login(user.username, PASSWORD);

		// The keys the server has now, which the private key unlocked in this tab belongs to.
		expect(loggedIn.publicKey).toBe(server.state.user.publicKey);
		const privateKey = getUnlockedSession()!.privateKey;
		expect(encodeKey(await publicKeyOf(privateKey))).toBe(server.state.user.publicKey);
		// And the recovery key that replaced the old one, which unlocks it.
		const notice = takeKeyUpgradeNotice();
		expect(notice).toEqual({ recoveryKey: expect.any(String), appsDisconnected: null });
		expect(await unlockedBy(notice!.recoveryKey!, server.state.recoveryKey!)).toEqual(privateKey);
	});

	it('keeps the new recovery key across a reload until the user says they saved it', async () => {
		const { user } = await accountFromBefore();
		const server = serverAccount(user);
		fakeServer(
			server.routes({
				'POST /api/user/keys': (body) => {
					server.store(body);
					return json({ appsDisconnected: 2 });
				}
			})
		);
		await login(user.username, PASSWORD);

		const notice = takeKeyUpgradeNotice();
		expect(notice).toEqual({ recoveryKey: expect.any(String), appsDisconnected: 2 });
		// As the login page does after a reload: it's still there.
		expect(hasUnsavedRecoveryKey()).toBe(true);
		expect(takeKeyUpgradeNotice()).toEqual(notice);

		confirmRecoveryKeySaved();
		expect(hasUnsavedRecoveryKey()).toBe(false);
		expect(takeKeyUpgradeNotice()).toBeNull();
	});

	it('shows it at the next login when it couldn’t be told whether the upgrade went through', async () => {
		const { user, privateKey: oldPrivateKey } = await accountFromBefore();
		const server = serverAccount(user);
		let reachable = true;
		fakeServer(
			server.routes({
				'GET /api/user': () => (reachable ? json(server.state.user) : offline()),
				'POST /api/user/keys': (body) => {
					server.store(body);
					reachable = false;
					return offline();
				}
			})
		);

		// The old keys for now, and nothing to show yet: the new recovery key may not be the one.
		await login(user.username, PASSWORD);
		expect(getUnlockedSession()!.privateKey).toEqual(oldPrivateKey);
		expect(takeKeyUpgradeNotice()).toBeNull();
		expect(getPendingRecoveryKey()).toMatchObject({ unconfirmed: true });

		// Logging in again, as the sync asks for when it finds the keys were replaced.
		reachable = true;
		await login(user.username, PASSWORD);
		const privateKey = getUnlockedSession()!.privateKey;
		expect(encodeKey(await publicKeyOf(privateKey))).toBe(server.state.user.publicKey);
		const notice = takeKeyUpgradeNotice();
		expect(notice?.recoveryKey).toEqual(expect.any(String));
		expect(await unlockedBy(notice!.recoveryKey!, server.state.recoveryKey!)).toEqual(privateKey);
	});

	it('forgets the new recovery key when the server didn’t take the upgrade', async () => {
		const { user, privateKey } = await accountFromBefore();
		const server = serverAccount(user);
		fakeServer(server.routes({ 'POST /api/user/keys': offline }));

		await login(user.username, PASSWORD);
		expect(getUnlockedSession()!.privateKey).toEqual(privateKey);
		expect(takeKeyUpgradeNotice()).toBeNull();
		expect(getPendingRecoveryKey()).toBeNull();
	});

	it('says so when another device upgraded the keys and changed the password', async () => {
		const { user } = await accountFromBefore();
		const server = serverAccount(user);
		const upgradedElsewhere = (await loadSodium()).crypto_box_keypair();
		fakeServer(
			server.routes({
				'POST /api/user/keys': async () => {
					server.state.user = await serverUserWith(
						user.id,
						upgradedElsewhere.privateKey,
						upgradedElsewhere.publicKey,
						'the new password'
					);
					return json({ message: 'Upgraded meanwhile', code: 'KEYS_CHANGED' }, 409);
				}
			})
		);

		await expect(login(user.username, PASSWORD)).rejects.toThrow(
			'Your password was changed on another device'
		);
		expect(getUnlockedSession()).toBeNull();
		// The recovery key this device made is no use: the other device's replaced it.
		expect(getPendingRecoveryKey()).toBeNull();
	});
});

describe('createRecoveryKey', () => {
	it('is for the private key unlocked in this tab, which the server checks is the account’s', async () => {
		const { user, privateKey } = await accountFromBefore();
		await db.users.put({
			id: user.id,
			username: user.username,
			email: user.email,
			// What this device last knew; another device may have upgraded the keys since.
			publicKey: encodeKey(new Uint8Array(32).fill(1)),
			privateKey: decodeKey(user.privateKey),
			salt: decodeKey(user.salt),
			nonce: decodeKey(user.nonce),
			kdfIterations: user.kdfIterations,
			preferences: defaultPreferences
		});
		storeUnlockedSession({ userId: user.id, privateKey, authKey: 'auth key' });
		const bodies = fakeServer({
			'PUT /api/user/recovery': () =>
				json({ message: 'Upgraded meanwhile', code: 'KEYS_CHANGED' }, 409)
		});

		await expect(createRecoveryKey(PASSWORD)).rejects.toThrow(
			'Your account’s encryption was upgraded on another device'
		);
		const [sent] = bodies['PUT /api/user/recovery'] as { publicKey: string }[];
		expect(sent.publicKey).toBe(user.publicKey);
	});
});
