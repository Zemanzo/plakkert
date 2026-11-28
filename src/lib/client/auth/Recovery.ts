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
import { publicKeyOf } from '../serialization/Serialize';
import { normalizeUsername, WrongPasswordError } from './Account';
import { fetchRecovery, putRecoveryKey, resetWithRecoveryKey } from './AuthApi';
import { getUnlockedSession } from './Session';

/** Thrown when setting a new password, if the recovery key isn't the account's. */
export class WrongRecoveryKeyError extends Error {}

const samePublicKey = async (privateKey: Uint8Array, publicKey: string) =>
	encodeKey(await publicKeyOf(privateKey)) === publicKey;

/**
 * Sets up a new recovery key for the logged-in user, which replaces the one they had. This
 * requires a connection to the server, and the password, so that someone who finds the app
 * unlocked can't make a recovery key of their own.
 *
 * @returns The recovery key, to show the user. It isn't kept anywhere else.
 */
export async function createRecoveryKey(password: string) {
	const session = getUnlockedSession();
	const user = session && (await db.users.get(session.userId));
	if (!session || !user || !(await samePublicKey(session.privateKey, user.publicKey))) {
		throw new Error('Log in again to make a recovery key.');
	}

	const recoveryKey = generateRecoveryKey();
	const [currentAuthKey, sealed] = await Promise.all([
		deriveAuthKey(password, user.username),
		sealWithRecoveryKey(session.privateKey, recoveryKey)
	]);
	try {
		await putRecoveryKey({ currentAuthKey, ...sealed });
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') {
			throw new WrongPasswordError('The password is wrong.');
		}
		throw error;
	}
	return recoveryKey;
}

/**
 * Sets a new password with the recovery key, for a user who forgot theirs. Like changing the
 * password, the private key stays the same, so notes and shares are unaffected. The recovery key
 * is replaced with a new one, and every device is logged out, this one included: log in with the
 * new password afterward.
 *
 * @returns The new recovery key, to show the user.
 */
export async function recoverAccount(rawUsername: string, typedKey: string, newPassword: string) {
	const username = normalizeUsername(rawUsername);
	const secret = parseRecoveryKey(typedKey);
	if (!secret) {
		throw new WrongRecoveryKeyError(
			'That isn’t a recovery key. It has 32 letters and digits, in groups of 4.'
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
		privateKey: encodeKey(encrypted.encryptedKey),
		salt: encodeKey(encrypted.salt),
		nonce: encodeKey(encrypted.nonce),
		kdfIterations: encrypted.iterations,
		newRecoveryKey: newSealed
	});
	return newRecoveryKey;
}
