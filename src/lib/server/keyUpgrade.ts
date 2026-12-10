import { and, eq, ne } from 'drizzle-orm';
import { db } from './db/index';
import { account, recoveryKeys, session, user } from './db/schema';
import { applyKeyPairUpgrade, parseKeyPairUpgrade, type KeyPairUpgrade } from './keys';
import { sha256 } from './mcp/crypto';
import {
	checkAuthKey,
	isAuthKey,
	isObject,
	parsePasswordKeys,
	type PasswordKeys,
	type Refusal
} from './password';
import { parseNewRecoveryKey, type NewRecoveryKey } from './recovery';

// Upgrading an account from before X-Wing to an X-Wing key pair, when the user logs in: their
// browser has the password then, which the new private key is encrypted with. See `keys.ts`.

/** A new X-Wing key pair for the account, and everything that holds its private key. */
export interface AccountKeyUpgrade extends KeyPairUpgrade, PasswordKeys {
	currentAuthKey: string;
	/**
	 * The new private key encrypted with a new recovery key, if the user has a recovery key: their
	 * old one only unlocks the old private key, so it's replaced, and they're shown the new one.
	 */
	recoveryKey: NewRecoveryKey | null;
}

/** Checks a request body to upgrade the account's keys, returning it, or what's wrong with it. */
export function parseAccountKeyUpgrade(body: unknown): AccountKeyUpgrade | { problem: string } {
	if (!isObject(body)) return { problem: 'Expected an object' };
	if (!isAuthKey(body.currentAuthKey)) return { problem: 'currentAuthKey is required' };
	const keyPair = parseKeyPairUpgrade(body);
	if ('problem' in keyPair) return keyPair;
	const passwordKeys = parsePasswordKeys(body);
	if ('problem' in passwordKeys) return passwordKeys;
	let recoveryKey: NewRecoveryKey | null = null;
	if (body.recoveryKey !== undefined && body.recoveryKey !== null) {
		const parsed = parseNewRecoveryKey(body.recoveryKey);
		if ('problem' in parsed) return { problem: `recoveryKey: ${parsed.problem}` };
		recoveryKey = parsed;
	}
	return { currentAuthKey: body.currentAuthKey, ...keyPair, ...passwordKeys, recoveryKey };
}

/**
 * Upgrades the account to its new X-Wing key pair, if `currentAuthKey` is right: a session alone
 * isn't enough, or it could replace the user's keys with someone else's. All at once: the public
 * key, the private key encrypted with the password, and with the recovery key. MCP grants go (see
 * `applyKeyPairUpgrade`), and other sessions end: their devices have the old private key, so they
 * log in again to get the new one. The password stays the same, and has to: the new private key is
 * encrypted with it, so if it was changed since it was checked, nothing changes.
 */
export async function upgradeAccountKeys(
	userId: string,
	currentSessionId: string,
	upgrade: AccountKeyUpgrade
): Promise<{ status: 200; body: { appsDisconnected: number } } | Refusal> {
	const checked = await checkAuthKey(userId, upgrade.currentAuthKey);
	if (!('credential' in checked)) return checked;
	const { credential } = checked;

	const outcome = db.transaction((tx) => {
		// Checking the auth key took a while, in which another device may have changed the password.
		const current = tx
			.select({ password: account.password })
			.from(account)
			.where(eq(account.id, credential.id))
			.get();
		if (current?.password !== credential.password) return 'password-changed';
		const hasRecoveryKey = !!tx
			.select({ userId: recoveryKeys.userId })
			.from(recoveryKeys)
			.where(eq(recoveryKeys.userId, userId))
			.get();
		if (hasRecoveryKey && !upgrade.recoveryKey) return 'recovery-key-required';
		const appsDisconnected = applyKeyPairUpgrade(tx, userId, upgrade);
		if (appsDisconnected === null) return 'keys-changed';

		const { privateKey, salt, nonce, kdfIterations, recoveryKey } = upgrade;
		tx.update(user)
			.set({ privateKey, salt, nonce, kdfIterations })
			.where(eq(user.id, userId))
			.run();
		if (recoveryKey) {
			const values = {
				authKeyHash: sha256(recoveryKey.recoveryAuthKey),
				privateKey: recoveryKey.privateKey,
				nonce: recoveryKey.nonce,
				createdAt: new Date()
			};
			tx.insert(recoveryKeys)
				.values({ userId, ...values })
				.onConflictDoUpdate({ target: recoveryKeys.userId, set: values })
				.run();
		}
		tx.delete(session)
			.where(and(eq(session.userId, userId), ne(session.id, currentSessionId)))
			.run();
		return { appsDisconnected };
	});

	if (outcome === 'password-changed') {
		return {
			status: 409,
			body: { message: 'The password was changed meanwhile', code: 'PASSWORD_CHANGED' }
		};
	}
	if (outcome === 'recovery-key-required') {
		return {
			status: 409,
			body: {
				message: 'The recovery key has to be replaced along with the keys',
				code: 'RECOVERY_KEY_REQUIRED'
			}
		};
	}
	if (outcome === 'keys-changed') {
		return {
			status: 409,
			body: { message: 'The account’s keys were upgraded meanwhile', code: 'KEYS_CHANGED' }
		};
	}
	return { status: 200, body: outcome };
}
