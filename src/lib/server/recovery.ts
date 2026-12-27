import { and, eq } from 'drizzle-orm';
import { auth } from './auth';
import { db } from './db/index';
import { account, recoveryKeys, session, user } from './db/schema';
import {
	applyKeyPairUpgrade,
	hasPublicKey,
	KEYS_CHANGED,
	parseKeyPairUpgrade,
	type KeyPairUpgrade
} from './keys';
import { sameHash, sha256 } from './mcp/crypto';
import { rateLimiter } from './mcp/rateLimit';
import {
	checkAuthKey,
	findCredential,
	isAuthKey,
	isKeyField,
	isObject,
	parsePasswordKeys,
	parsePublicKey,
	type PasswordKeys,
	type Refusal
} from './password';

// Recovery keys: when users forget their password, they can set a new one with their recovery key.
// The server keeps their private key encrypted with it, which only they can decrypt, and hands it
// over to whoever proves they have the recovery key, with the auth key derived from it. See
// `src/lib/client/cryptography/RecoveryKey.ts`. Recovery keys are random and long, so unlike
// passwords, their auth key can't be guessed from a fast hash of it.

/**
 * Recovery attempts per username, for both steps together. Recovery keys can't be guessed anyway;
 * this keeps anyone from trying. Recovering takes two requests, so a few typos still leave room.
 */
export const recoveryAttemptAllowed = rateLimiter(10, 60 * 60 * 1000);

/** Usernames are short; anything much longer isn't one. */
const MAX_USERNAME_LENGTH = 256;

/** A recovery key, as the browser sends it: its auth key, and the private key encrypted with it. */
export interface NewRecoveryKey {
	recoveryAuthKey: string;
	privateKey: string;
	nonce: string;
}

/** Setting up a recovery key, which needs the current password, as its auth key. */
export interface RecoverySetup extends NewRecoveryKey {
	currentAuthKey: string;
	/** The public key of the private key it encrypts, which must still be the account's. */
	publicKey: string;
}

/** Proof of having the recovery key of an account. */
export interface RecoveryProof {
	username: string;
	recoveryAuthKey: string;
}

/**
 * A new password, set with the recovery key. That recovery key is replaced with a new one, as it
 * may have been seen while it was typed in. An account from before X-Wing gets its X-Wing key pair
 * at the same time (see `keys.ts`), as its private key is encrypted again anyway.
 */
export interface RecoveryReset extends RecoveryProof, PasswordKeys {
	newAuthKey: string;
	/**
	 * The public key of the private key that's encrypted: the account's, or with an upgrade, its new
	 * one. Checked against the account's, as for a password change (see `changePassword`).
	 */
	publicKey: string;
	newRecoveryKey: NewRecoveryKey;
	upgrade: KeyPairUpgrade | null;
}

type Problem = { problem: string };

/** Checks a new recovery key: its auth key, and the private key encrypted with it. */
export function parseNewRecoveryKey(body: unknown): NewRecoveryKey | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { recoveryAuthKey, privateKey, nonce } = body;
	if (!isAuthKey(recoveryAuthKey) || !isKeyField(recoveryAuthKey)) {
		return { problem: 'recoveryAuthKey must be base64' };
	}
	if (!isKeyField(privateKey) || privateKey.length === 0) {
		return { problem: 'privateKey must be base64' };
	}
	if (!isKeyField(nonce) || nonce.length === 0) return { problem: 'nonce must be base64' };
	return { recoveryAuthKey, privateKey, nonce };
}

/** Checks a request body to set up a recovery key, returning it, or what's wrong with it. */
export function parseRecoverySetup(body: unknown): RecoverySetup | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	if (!isAuthKey(body.currentAuthKey)) return { problem: 'currentAuthKey is required' };
	const publicKey = parsePublicKey(body);
	if (typeof publicKey !== 'string') return publicKey;
	const recoveryKey = parseNewRecoveryKey(body);
	if ('problem' in recoveryKey) return recoveryKey;
	return { currentAuthKey: body.currentAuthKey, publicKey, ...recoveryKey };
}

/** Like the auth's own: usernames are stored in lowercase. */
const normalizeUsername = (username: string) => username.trim().toLowerCase();

/** Checks a request body with a username and recovery key, returning them, or what's wrong. */
export function parseRecoveryProof(body: unknown): RecoveryProof | Problem {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { username, recoveryAuthKey } = body;
	if (typeof username !== 'string' || !username.trim() || username.length > MAX_USERNAME_LENGTH) {
		return { problem: 'username is required' };
	}
	if (!isAuthKey(recoveryAuthKey) || !isKeyField(recoveryAuthKey)) {
		return { problem: 'recoveryAuthKey must be base64' };
	}
	return { username: normalizeUsername(username), recoveryAuthKey };
}

/** Checks a request body to set a new password with a recovery key. */
export function parseRecoveryReset(body: unknown): RecoveryReset | Problem {
	const proof = parseRecoveryProof(body);
	if ('problem' in proof) return proof;
	const { newAuthKey, newRecoveryKey } = body as Record<string, unknown>;
	if (!isAuthKey(newAuthKey)) return { problem: 'newAuthKey is required' };
	const publicKey = parsePublicKey(body as Record<string, unknown>);
	if (typeof publicKey !== 'string') return publicKey;
	const keys = parsePasswordKeys(body as Record<string, unknown>);
	if ('problem' in keys) return keys;
	const recoveryKey = parseNewRecoveryKey(newRecoveryKey);
	if ('problem' in recoveryKey) return { problem: `newRecoveryKey: ${recoveryKey.problem}` };
	const rawUpgrade = (body as Record<string, unknown>).upgrade;
	let upgrade: KeyPairUpgrade | null = null;
	if (rawUpgrade !== undefined && rawUpgrade !== null) {
		const parsed = parseKeyPairUpgrade(rawUpgrade);
		if ('problem' in parsed) return { problem: `upgrade: ${parsed.problem}` };
		if (parsed.publicKey !== publicKey) {
			return { problem: 'publicKey must be the new one of the upgrade' };
		}
		upgrade = parsed;
	}
	return { ...proof, newAuthKey, publicKey, ...keys, newRecoveryKey: recoveryKey, upgrade };
}

/** When the user set up their recovery key, or null if they have none. */
export function recoveryKeyCreatedAt(userId: string) {
	const row = db
		.select({ createdAt: recoveryKeys.createdAt })
		.from(recoveryKeys)
		.where(eq(recoveryKeys.userId, userId))
		.get();
	return row?.createdAt ?? null;
}

/**
 * Sets up the user's recovery key, or replaces the one they had, if `currentAuthKey` is right. A
 * session alone isn't enough: with it, anyone could add a recovery key of their own, and keep
 * access after the user changes their password. Only for the account's current keys: a device
 * that still has the private key from before another device upgraded them would replace the
 * recovery key with one that unlocks only the old private key.
 */
export async function setRecoveryKey(
	userId: string,
	setup: RecoverySetup
): Promise<{ status: 200 } | Refusal> {
	const checked = await checkAuthKey(userId, setup.currentAuthKey);
	if (!('credential' in checked)) return checked;

	const values = {
		authKeyHash: sha256(setup.recoveryAuthKey),
		privateKey: setup.privateKey,
		nonce: setup.nonce,
		createdAt: new Date()
	};
	const stored = db.transaction((tx) => {
		if (!hasPublicKey(tx, userId, setup.publicKey)) return false;
		tx.insert(recoveryKeys)
			.values({ userId, ...values })
			.onConflictDoUpdate({ target: recoveryKeys.userId, set: values })
			.run();
		return true;
	});
	return stored ? { status: 200 } : KEYS_CHANGED;
}

const INVALID_RECOVERY_KEY: Refusal = {
	status: 403,
	body: {
		// The same whether there's no such user, or they have no recovery key, or another one.
		message: 'That isn’t the recovery key of this account',
		code: 'INVALID_RECOVERY_KEY'
	}
};

function findRecoveryKey({ username, recoveryAuthKey }: RecoveryProof) {
	const row = db
		.select({
			userId: user.id,
			publicKey: user.publicKey,
			authKeyHash: recoveryKeys.authKeyHash,
			privateKey: recoveryKeys.privateKey,
			nonce: recoveryKeys.nonce
		})
		.from(recoveryKeys)
		.innerJoin(user, eq(user.id, recoveryKeys.userId))
		.where(eq(user.username, username))
		.get();
	return row && sameHash(row.authKeyHash, sha256(recoveryAuthKey)) ? row : null;
}

/**
 * The user's private key as encrypted with their recovery key, and their public key to check it
 * with, if the recovery key is right.
 */
export function openRecovery(
	proof: RecoveryProof
): { status: 200; body: { publicKey: string; privateKey: string; nonce: string } } | Refusal {
	const found = findRecoveryKey(proof);
	if (!found) return INVALID_RECOVERY_KEY;
	const { publicKey, privateKey, nonce } = found;
	return { status: 200, body: { publicKey, privateKey, nonce } };
}

/**
 * Sets a new password with the recovery key: like changing the password, but the recovery key
 * proves it's the user rather than the current password. The recovery key is replaced with the
 * new one at the same time, and every session ends, so the user logs in again everywhere. With an
 * upgrade, the account gets its X-Wing key pair too.
 */
export async function resetWithRecoveryKey(
	reset: RecoveryReset
): Promise<{ status: 200 } | Refusal> {
	const found = findRecoveryKey(reset);
	if (!found) return INVALID_RECOVERY_KEY;
	const credential = findCredential(found.userId);
	if (!credential) {
		return { status: 400, body: { message: 'This account has no password', code: 'NO_PASSWORD' } };
	}
	const { password } = await auth.$context;
	const newHash = await password.hash(reset.newAuthKey);

	const outcome = db.transaction((tx) => {
		// Checked before anything is written. (Transactions are synchronous, so nothing can change
		// in between.) The private key is the account's, or with an upgrade, the one that replaces
		// the account's X25519 key.
		const expected = reset.upgrade ? reset.upgrade.legacyPublicKey : reset.publicKey;
		if (!hasPublicKey(tx, found.userId, expected)) return 'keys-changed';
		// Only if the recovery key is still the one that was checked, so it's used only once.
		const updated = tx
			.update(recoveryKeys)
			.set({
				authKeyHash: sha256(reset.newRecoveryKey.recoveryAuthKey),
				privateKey: reset.newRecoveryKey.privateKey,
				nonce: reset.newRecoveryKey.nonce,
				createdAt: new Date()
			})
			.where(
				and(eq(recoveryKeys.userId, found.userId), eq(recoveryKeys.authKeyHash, found.authKeyHash))
			)
			.run();
		if (updated.changes !== 1) return 'recovery-key-changed';
		if (reset.upgrade) applyKeyPairUpgrade(tx, found.userId, reset.upgrade);

		tx.update(account).set({ password: newHash }).where(eq(account.id, credential.id)).run();
		const { privateKey, salt, nonce, kdfIterations } = reset;
		tx.update(user)
			.set({ privateKey, salt, nonce, kdfIterations })
			.where(eq(user.id, found.userId))
			.run();
		tx.delete(session).where(eq(session.userId, found.userId)).run();
		return 'reset';
	});
	if (outcome === 'keys-changed') return KEYS_CHANGED;
	if (outcome === 'recovery-key-changed') {
		return {
			status: 409,
			body: { message: 'The recovery key was changed meanwhile', code: 'RECOVERY_KEY_CHANGED' }
		};
	}
	return { status: 200 };
}
