import { request } from '../Api';
import { INVITE_CODE_HEADER, type RegistrationMode } from '#lib/registration.js';

/** The current user as returned by `/api/user`. Binary fields are base64 encoded. */
export interface ServerUser {
	id: string;
	username: string;
	email: string;
	publicKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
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

export function signInUsername(username: string, password: string) {
	return postAuth('sign-in/username', { username, password, rememberMe: true }) as Promise<{
		user: { id: string };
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
 */
export async function changePasswordAndKey(body: {
	currentAuthKey: string;
	newAuthKey: string;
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

/** Sets up a recovery key, or replaces the one there was. Needs the current password's auth key. */
export async function putRecoveryKey(body: SealedRecoveryKey & { currentAuthKey: string }) {
	await postJson('/api/user/recovery', body, 'PUT');
}

/** The private key as encrypted with the recovery key, if `recoveryAuthKey` is the right one. */
export async function fetchRecovery(username: string, recoveryAuthKey: string) {
	const response = await postJson('/api/recovery', { username, recoveryAuthKey });
	return (await response.json()) as { publicKey: string; privateKey: string; nonce: string };
}

/** Sets a new password with the recovery key, and replaces the recovery key with a new one. */
export async function resetWithRecoveryKey(body: {
	username: string;
	recoveryAuthKey: string;
	newAuthKey: string;
	privateKey: string;
	salt: string;
	nonce: string;
	kdfIterations: number;
	newRecoveryKey: SealedRecoveryKey;
}) {
	await postJson('/api/recovery/reset', body);
}

export function signOut() {
	return postAuth('sign-out', {});
}

export async function fetchServerUser() {
	const response = await request('/api/user');
	return (await response.json()) as ServerUser;
}
