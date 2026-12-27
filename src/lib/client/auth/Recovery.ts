// Recovery keys, for users who forget their password: setting one up while logged in, and setting
// a new password with it. See `../cryptography/RecoveryKey.ts` for what the key is, and
// `src/lib/server/recovery.ts` for what the server does with it.

import { ApiError } from '../Api';
import { db } from '../Database';
import { decodeKey, deriveAuthKey, encodeKey, encryptPrivateKey } from '../cryptography/PrivateKey';
import {
	deriveRecoveryKeys,
	generateRecoveryKey,
	openWithRecoveryKey,
	parseRecoveryKey,
	sealWithRecoveryKey
} from '../cryptography/RecoveryKey';
import { isX25519PrivateKey, loadKeys } from '#lib/keys.js';
import { publicKeyOf } from '../serialization/Serialize';
import { normalizeUsername, WrongPasswordError } from './Account';
import {
	fetchRecovery,
	putRecoveryKey,
	resetWithRecoveryKey,
	type KeyPairUpgrade
} from './AuthApi';
import { getUnlockedSession } from './Session';

/** Thrown when setting a new password, if the recovery key isn't the account's. */
export class WrongRecoveryKeyError extends Error {}

async function samePublicKey(privateKey: Uint8Array, publicKey: string) {
	try {
		return encodeKey(await publicKeyOf(privateKey)) === publicKey;
	} catch {
		return false; // Not a private key at all.
	}
}

/**
 * Sets up a new recovery key for the logged-in user, which replaces the one they had. This
 * requires a connection to the server, and the password, so that someone who finds the app
 * unlocked can't make a recovery key of their own.
 *
 * The server only takes it for the account's current keys: this device's private key may be one
 * from before another device upgraded the account, which the recovery key would then unlock
 * instead of the current one.
 *
 * @returns The recovery key, to show the user. It isn't kept anywhere else.
 */
export async function createRecoveryKey(password: string) {
	const session = getUnlockedSession();
	const username = session && (await db.users.get(session.userId))?.username;
	if (!session || !username) throw new Error('Log in again to make a recovery key.');
	let publicKey: string;
	try {
		publicKey = encodeKey(await publicKeyOf(session.privateKey));
	} catch {
		throw new Error('Log in again to make a recovery key.');
	}

	const recoveryKey = generateRecoveryKey();
	const [currentAuthKey, sealed] = await Promise.all([
		deriveAuthKey(password, username),
		sealWithRecoveryKey(session.privateKey, recoveryKey)
	]);
	try {
		await putRecoveryKey({ currentAuthKey, publicKey, ...sealed });
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') {
			throw new WrongPasswordError('The password is wrong.');
		}
		if (error instanceof ApiError && error.code === 'KEYS_CHANGED') {
			throw new Error(
				'Your account’s encryption was upgraded on another device. Log in again to make a recovery key.',
				{ cause: error }
			);
		}
		throw error;
	}
	return recoveryKey;
}

/**
 * Sets a new password with the recovery key, for a user who forgot theirs. Like changing the
 * password, the private key stays the same, so notes and shares are unaffected. The recovery key
 * is replaced with a new one, and every device is logged out, this one included: log in with the
 * new password afterward. An account from before X-Wing gets its X-Wing key pair at the same time,
 * as logging in would do (see `upgradeAccountKeys` in `./Account`).
 *
 * @returns The new recovery key, to show the user.
 */
export async function recoverAccount(rawUsername: string, typedKey: string, newPassword: string) {
	const username = normalizeUsername(rawUsername);
	const secret = parseRecoveryKey(typedKey);
	if (!secret) {
		throw new WrongRecoveryKeyError(
			'That isn’t a recovery key. It has 52 letters and digits in groups of 4, or 32 if you made it before December 2026.'
		);
	}
	const { authKey: recoveryAuthKey, encryptionKey } = await deriveRecoveryKeys(secret);

	let sealed: Awaited<ReturnType<typeof fetchRecovery>>;
	try {
		sealed = await fetchRecovery(username, recoveryAuthKey);
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_RECOVERY_KEY') {
			throw new WrongRecoveryKeyError(
				'That isn’t the recovery key of this account. Check the username, and the key.'
			);
		}
		throw error;
	}

	let privateKey: Uint8Array | null = null;
	try {
		privateKey = await openWithRecoveryKey(
			decodeKey(sealed.privateKey),
			decodeKey(sealed.nonce),
			encryptionKey
		);
	} catch {
		// Handled below.
	}
	if (!privateKey || !(await samePublicKey(privateKey, sealed.publicKey))) {
		throw new Error('This recovery key fits, but what it unlocks is damaged.');
	}

	let upgrade: KeyPairUpgrade | undefined;
	if (isX25519PrivateKey(privateKey)) {
		const upgraded = (await loadKeys()).upgradeKeyPair(privateKey);
		privateKey = upgraded.privateKey;
		upgrade = {
			publicKey: encodeKey(upgraded.publicKey),
			legacyPublicKey: encodeKey(upgraded.legacyPublicKey)
		};
	}

	const newRecoveryKey = generateRecoveryKey();
	const [encrypted, newAuthKey, newSealed] = await Promise.all([
		encryptPrivateKey(privateKey, newPassword),
		deriveAuthKey(newPassword, username),
		sealWithRecoveryKey(privateKey, newRecoveryKey)
	]);
	await resetWithRecoveryKey({
		username,
		recoveryAuthKey,
		newAuthKey,
		publicKey: upgrade?.publicKey ?? sealed.publicKey,
		privateKey: encodeKey(encrypted.encryptedKey),
		salt: encodeKey(encrypted.salt),
		nonce: encodeKey(encrypted.nonce),
		kdfIterations: encrypted.iterations,
		newRecoveryKey: newSealed,
		upgrade
	});
	return newRecoveryKey;
}
