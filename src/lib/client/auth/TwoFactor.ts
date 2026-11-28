// Two-factor authentication with an authenticator app, as Better Auth's two-factor plugin does it
// (see `src/lib/server/auth.ts`). The server keeps the app's secret; it guards logging in, not the
// private key, which the password still unlocks. Changing it needs the password, as its auth key.

import { ApiError } from '../Api';
import { db } from '../Database';
import { deriveAuthKey } from '../cryptography/PrivateKey';
import { WrongPasswordError } from './Account';
import {
	disableTwoFactor,
	enableTwoFactor,
	fetchServerUser,
	generateBackupCodes,
	verifyTotp
} from './AuthApi';
import { getUnlockedSession } from './Session';

/** What the authenticator app shows the account as. */
const ISSUER = 'Plakkert';

/** The auth key for the logged-in user's password, to send as the server password. */
async function authKeyFor(password: string) {
	const session = getUnlockedSession();
	const user = session && (await db.users.get(session.userId));
	if (!user) throw new Error('Log in again, then try again.');
	return { authKey: await deriveAuthKey(password, user.username), username: user.username };
}

/** Runs a request that needs the password, turning a wrong one into a {@link WrongPasswordError}. */
async function withPassword<T>(run: () => Promise<T>) {
	try {
		return await run();
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') {
			throw new WrongPasswordError('The password is wrong.');
		}
		throw error;
	}
}

/** Whether the logged-in user has two-factor authentication on. Needs a connection. */
export async function isTwoFactorEnabled() {
	return !!(await fetchServerUser()).twoFactorEnabled;
}

/**
 * The secret for the authenticator app, as a link to put in a QR code. The server labels it with
 * the account's email address, which users here don't have (it's a random placeholder), so it's
 * relabeled with the username. The secret, and so the codes, stay the same.
 */
export function otpauthLink(serverLink: string, username: string) {
	const params = new URL(serverLink).searchParams;
	params.set('issuer', ISSUER);
	const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(username)}`;
	return { link: `otpauth://totp/${label}?${params}`, secret: params.get('secret') ?? '' };
}

/**
 * Starts setting up two-factor authentication. It's only on once {@link confirmTwoFactor} checked
 * a code from the app, so a user who doesn't finish isn't locked out.
 *
 * @returns The link for the QR code, the secret to type in instead, and the backup codes.
 */
export async function startTwoFactor(password: string) {
	const { authKey, username } = await authKeyFor(password);
	const { totpURI, backupCodes } = await withPassword(() => enableTwoFactor(authKey));
	return { ...otpauthLink(totpURI, username), backupCodes };
}

/** Thrown when the code from the app, to finish setting it up, is wrong. */
export class WrongSetupCodeError extends Error {}

/** Turns two-factor authentication on, once the app gives the right code. */
export async function confirmTwoFactor(code: string) {
	try {
		await verifyTotp(code.replace(/\s/g, ''));
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_CODE') {
			throw new WrongSetupCodeError(
				'That code isn’t right. Check that the time on your phone is right, too.'
			);
		}
		throw error;
	}
}

export async function turnOffTwoFactor(password: string) {
	const { authKey } = await authKeyFor(password);
	await withPassword(() => disableTwoFactor(authKey));
}

/** New backup codes, which replace the old ones. */
export async function newBackupCodes(password: string) {
	const { authKey } = await authKeyFor(password);
	return (await withPassword(() => generateBackupCodes(authKey))).backupCodes;
}
