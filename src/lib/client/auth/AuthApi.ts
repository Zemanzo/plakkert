import { ApiError, request } from '../Api';
import { INVITE_CODE_HEADER, type RegistrationMode } from '#lib/registration.js';

/** The current user as returned by `/api/user`. Binary fields are base64 encoded. */
export interface ServerUser {
	id: string;
	username: string;
	email: string;
	publicKey: string;
	/** For accounts from before X-Wing: the X25519 public key they had. */
	legacyPublicKey?: string | null;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
	twoFactorEnabled?: boolean | null;
}

/**
 * Thrown by signing in when the account also needs a code from an authenticator app (or a backup
 * code): there's no session until {@link verifyTotp} or {@link verifyBackupCode} gets one. A 401,
 * like other sign-ins that didn't get a session.
 */
export class TwoFactorRequiredError extends ApiError {
	constructor() {
		super('A code from the authenticator app is needed', 401, 'TWO_FACTOR_REQUIRED');
	}
}

async function postAuth(
	path: string,
	body: Record<string, unknown>,
	headers: Record<string, string> = {}
) {
	const response = await request(`/api/auth/${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(body)
	});
	return response.json();
}

export async function signInUsername(username: string, password: string) {
	const result = (await postAuth('sign-in/username', { username, password, rememberMe: true })) as
		{ user: { id: string } } | { twoFactorRedirect: true };
	if ('twoFactorRedirect' in result) throw new TwoFactorRequiredError();
	return result;
}

/** Finishes signing in with a code from the authenticator app; or, while setting it up, checks one. */
export function verifyTotp(code: string) {
	return postAuth('two-factor/verify-totp', { code });
}

/** Finishes signing in with a backup code, which then can't be used again. */
export function verifyBackupCode(code: string) {
	return postAuth('two-factor/verify-backup-code', { code });
}

/**
 * Starts setting up two-factor authentication: it's on once a code from the app is verified with
 * {@link verifyTotp}. Needs the auth key, as the server password.
 */
export function enableTwoFactor(authKey: string) {
	return postAuth('two-factor/enable', { password: authKey }) as Promise<{
		totpURI: string;
		backupCodes: string[];
	}>;
}

export function disableTwoFactor(authKey: string) {
	return postAuth('two-factor/disable', { password: authKey });
}

/** New backup codes, which replace the ones there were. */
export function generateBackupCodes(authKey: string) {
	return postAuth('two-factor/generate-backup-codes', { password: authKey }) as Promise<{
		backupCodes: string[];
	}>;
}

/**
 * @param inviteCode Needed when registration is invite only.
 */
export function signUpEmail(
	body: {
		email: string;
		name: string;
		username: string;
		password: string;
		publicKey: string;
		/** For an account made from a backup of an account from before X-Wing. */
		legacyPublicKey?: string;
		privateKey: string;
		salt: string;
		nonce: string;
		kdfIterations: number;
	},
	inviteCode?: string
) {
	return postAuth(
		'sign-up/email',
		{ ...body, rememberMe: true },
		inviteCode ? { [INVITE_CODE_HEADER]: inviteCode } : {}
	) as Promise<{
		user: { id: string };
	}>;
}

/** Whether anyone can create an account, only people with an invite code, or nobody. */
export async function fetchRegistrationMode() {
	const response = await request('/api/registration');
	return ((await response.json()) as { mode: RegistrationMode }).mode;
}

export function changePassword(currentPassword: string, newPassword: string) {
	return postAuth('change-password', { currentPassword, newPassword, revokeOtherSessions: false });
}

/**
 * Changes the password: the server password becomes the new auth key, and the private key is
 * replaced with the one encrypted with the new password. Other sessions are ended. With the same
 * auth key, only the private key is replaced, e.g. after encrypting it with stronger settings.
 * Refused with `KEYS_CHANGED` if `publicKey`, of the private key, isn't the account's anymore.
 */
export async function changePasswordAndKey(body: {
	currentAuthKey: string;
	newAuthKey: string;
	publicKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
}) {
	await request('/api/user/password', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
}

/** Deletes the account and everything of the user's on the server. Needs the current auth key. */
export async function deleteServerAccount(currentAuthKey: string) {
	await postJson('/api/user/delete', { currentAuthKey });
}

/** A recovery key as the server keeps it: its auth key, and the private key encrypted with it. */
export interface SealedRecoveryKey {
	recoveryAuthKey: string;
	privateKey: string;
	nonce: string;
}

const postJson = (path: string, body: unknown, method = 'POST') =>
	request(path, {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});

/** When the user set up their recovery key, or null if they have none. */
export async function fetchRecoveryKeyCreatedAt() {
	const response = await request('/api/user/recovery');
	const { createdAt } = (await response.json()) as { createdAt: number | null };
	return createdAt === null ? null : new Date(createdAt);
}

/**
 * Sets up a recovery key, or replaces the one there was. Needs the current password's auth key,
 * and the public key of the private key it holds, which must be the account's (else `KEYS_CHANGED`).
 */
export async function putRecoveryKey(
	body: SealedRecoveryKey & { currentAuthKey: string; publicKey: string }
) {
	await postJson('/api/user/recovery', body, 'PUT');
}

/** The private key as encrypted with the recovery key, if `recoveryAuthKey` is the right one. */
export async function fetchRecovery(username: string, recoveryAuthKey: string) {
	const response = await postJson('/api/recovery', { username, recoveryAuthKey });
	return (await response.json()) as { publicKey: string; privateKey: string; nonce: string };
}

/** An account's new X-Wing public key, and the X25519 one it replaces. */
export interface KeyPairUpgrade {
	publicKey: string;
	legacyPublicKey: string;
}

/**
 * Sets a new password with the recovery key, and replaces the recovery key with a new one. With
 * `upgrade`, an account from before X-Wing gets its X-Wing key pair too.
 */
export async function resetWithRecoveryKey(body: {
	username: string;
	recoveryAuthKey: string;
	newAuthKey: string;
	/** Of the private key that's sent: with an upgrade, the new one. */
	publicKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
	newRecoveryKey: SealedRecoveryKey;
	upgrade?: KeyPairUpgrade;
}) {
	await postJson('/api/recovery/reset', body);
}

/**
 * Upgrades an account from before X-Wing to its X-Wing key pair, with the new private key
 * encrypted with the password, and with a new recovery key if the user has one. Needs the current
 * password's auth key. Other sessions end, and MCP grants go.
 */
export async function upgradeKeyPair(
	body: KeyPairUpgrade & {
		currentAuthKey: string;
		privateKey: string;
		salt: string;
		nonce: string;
		kdfIterations: number;
		recoveryKey: SealedRecoveryKey | null;
	}
) {
	const response = await postJson('/api/user/keys', body);
	return (await response.json()) as { appsDisconnected: number };
}

export function signOut() {
	return postAuth('sign-out', {});
}

export async function fetchServerUser() {
	const response = await request('/api/user');
	return (await response.json()) as ServerUser;
}
