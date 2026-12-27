import { and, eq, ne } from 'drizzle-orm';
import { auth } from './auth';
import { db } from './db/index';
import { account, session, user } from './db/schema';
import { hasPublicKey, isPublicKeyField, KEYS_CHANGED } from './keys';

/** Auth keys are 32 bytes in base64; anything much longer is a mistake. Like Better Auth's limit. */
const MAX_AUTH_KEY_LENGTH = 128;
/** The encrypted private key, salt and nonce are each a few dozen bytes in base64. */
const MAX_KEY_FIELD_LENGTH = 1024;
/** Lower than this, and the password would be easier to guess from the encrypted private key. */
const MIN_KDF_ITERATIONS = 100_000;
/** Higher than this, and logging in would take minutes. */
const MAX_KDF_ITERATIONS = 10_000_000;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A new password: its auth key, and the private key encrypted with it. */
export interface PasswordChange {
	currentAuthKey: string;
	newAuthKey: string;
	/**
	 * The public key of the private key that's encrypted, which must still be the account's: see
	 * `hasPublicKey`.
	 */
	publicKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
}

/** The private key encrypted with a new password, and how. */
export type PasswordKeys = Pick<PasswordChange, 'privateKey' | 'salt' | 'nonce' | 'kdfIterations'>;

/** Checks the public key of the private key a request encrypts, or says what's wrong. */
export function parsePublicKey(body: Record<string, unknown>): string | { problem: string } {
	return isPublicKeyField(body.publicKey) ? body.publicKey : { problem: 'publicKey is required' };
}

export const isAuthKey = (value: unknown): value is string =>
	typeof value === 'string' && value.length > 0 && value.length <= MAX_AUTH_KEY_LENGTH;

export const isKeyField = (value: unknown): value is string =>
	typeof value === 'string' && value.length <= MAX_KEY_FIELD_LENGTH && BASE64.test(value);

export const isObject = (body: unknown): body is Record<string, unknown> =>
	typeof body === 'object' && body !== null;

/** Checks a request body, returning the change, or what's wrong with it. */
export function parsePasswordChange(body: unknown): PasswordChange | { problem: string } {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { currentAuthKey, newAuthKey } = body;
	if (!isAuthKey(currentAuthKey)) return { problem: 'currentAuthKey is required' };
	if (!isAuthKey(newAuthKey)) return { problem: 'newAuthKey is required' };
	const publicKey = parsePublicKey(body);
	if (typeof publicKey !== 'string') return publicKey;
	const keys = parsePasswordKeys(body);
	if ('problem' in keys) return keys;
	return { currentAuthKey, newAuthKey, publicKey, ...keys };
}

/** Checks the private key encrypted with a new password, returning it, or what's wrong with it. */
export function parsePasswordKeys(
	body: Record<string, unknown>
): PasswordKeys | { problem: string } {
	const { privateKey, salt, nonce, kdfIterations } = body;
	if (!isKeyField(privateKey)) return { problem: 'privateKey must be base64' };
	if (!isKeyField(salt)) return { problem: 'salt must be base64' };
	if (!isKeyField(nonce)) return { problem: 'nonce must be base64' };
	if (
		typeof kdfIterations !== 'number' ||
		!Number.isInteger(kdfIterations) ||
		kdfIterations < MIN_KDF_ITERATIONS ||
		kdfIterations > MAX_KDF_ITERATIONS
	) {
		return { problem: `kdfIterations must be a whole number from ${MIN_KDF_ITERATIONS}` };
	}
	return { privateKey, salt, nonce, kdfIterations };
}

/** Why a request was refused, as the response's status and body. */
export type Refusal = { status: 400 | 403 | 409; body: { message: string; code: string } };

export type PasswordChangeResult = { status: 200 } | Refusal;

/** The user's server password: the hash of their auth key. */
export function findCredential(userId: string) {
	const credential = db
		.select({ id: account.id, password: account.password })
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, 'credential')))
		.get();
	return credential?.password ? { id: credential.id, password: credential.password } : null;
}

/**
 * Checks that `authKey` is the user's current server password, which only someone who knows the
 * password has, unlike a session.
 *
 * @returns Their credential, or why the request is refused.
 */
export async function checkAuthKey(
	userId: string,
	authKey: string
): Promise<{ credential: { id: string; password: string } } | Refusal> {
	const credential = findCredential(userId);
	if (!credential) {
		return { status: 400, body: { message: 'This account has no password', code: 'NO_PASSWORD' } };
	}
	const { password } = await auth.$context;
	if (!(await password.verify({ hash: credential.password, password: authKey }))) {
		return {
			status: 403,
			body: { message: 'The current password is wrong', code: 'INVALID_PASSWORD' }
		};
	}
	return { credential };
}

/**
 * Changes the user's password, if `currentAuthKey` is right: the server password becomes the new
 * auth key, and the private key is replaced with the one encrypted with the new password. Both
 * change together, as one without the other would lock the user out of their notes.
 *
 * Other sessions are ended, so devices that are logged in elsewhere have to log in with the new
 * password. The session that made the change stays. With the same auth key, only the private key
 * is replaced, e.g. when it's encrypted again with stronger settings, and sessions stay.
 *
 * Only if the account's keys are still those of the private key that was encrypted: if another
 * device upgraded them meanwhile, this one would replace the new private key with the old one.
 */
export async function changePassword(
	userId: string,
	currentSessionId: string,
	change: PasswordChange
): Promise<PasswordChangeResult> {
	const checked = await checkAuthKey(userId, change.currentAuthKey);
	if (!('credential' in checked)) return checked;
	const { credential } = checked;

	const { password } = await auth.$context;
	const isNewPassword = change.newAuthKey !== change.currentAuthKey;
	const newHash = isNewPassword ? await password.hash(change.newAuthKey) : credential.password;

	const changed = db.transaction((tx) => {
		if (!hasPublicKey(tx, userId, change.publicKey)) return 'keys-changed';
		// Only if the password is still the one that was checked, in case it changed meanwhile.
		const updated = tx
			.update(account)
			.set({ password: newHash })
			.where(and(eq(account.id, credential.id), eq(account.password, credential.password)))
			.run();
		if (updated.changes !== 1) return 'password-changed';

		const { privateKey, salt, nonce, kdfIterations } = change;
		tx.update(user)
			.set({ privateKey, salt, nonce, kdfIterations })
			.where(eq(user.id, userId))
			.run();
		if (isNewPassword) {
			tx.delete(session)
				.where(and(eq(session.userId, userId), ne(session.id, currentSessionId)))
				.run();
		}
		return 'changed';
	});
	if (changed === 'keys-changed') return KEYS_CHANGED;
	if (changed === 'password-changed') {
		return {
			status: 409,
			body: { message: 'The password was changed meanwhile', code: 'PASSWORD_CHANGED' }
		};
	}
	return { status: 200 };
}
