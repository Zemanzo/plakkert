import { db, type User } from '../Database';
import {
	decodeKey,
	decryptPrivateKey,
	deriveAuthKey,
	encodeKey,
	encryptPrivateKey,
	KDF_ITERATIONS,
	LEGACY_KDF_ITERATIONS
} from '../cryptography/PrivateKey';
import type { BackupManifest } from '#lib/backup.js';
import { isX25519PrivateKey, loadKeys, sameBytes } from '#lib/keys.js';
import { generateRecoveryKey, sealWithRecoveryKey } from '../cryptography/RecoveryKey';
import { generateUserKeys } from '../serialization/Serialize';
import { defaultPreferences } from '../settings/Preferences';
import { ApiError, OfflineError } from '../Api';
import { syncEngine } from '../sync/Sync.svelte';
import { localUser } from '../User.svelte';
import {
	changePassword,
	changePasswordAndKey,
	deleteServerAccount,
	fetchRecoveryKeyCreatedAt,
	fetchServerUser,
	signInUsername,
	signOut,
	signUpEmail,
	TwoFactorRequiredError,
	upgradeKeyPair,
	verifyBackupCode,
	verifyTotp,
	type ServerUser
} from './AuthApi';
import { forgetUser } from './ForgetUser';
import {
	clearUnlockedSession,
	forgetLastUsername,
	getPendingRecoveryKey,
	getUnlockedSession,
	setLastUsername,
	setPendingRecoveryKey,
	storeUnlockedSession,
	updateSessionAuthKey
} from './Session';

/** Thrown when changing the password or deleting the account, if the current password that was entered is wrong. */
export class WrongPasswordError extends Error {}

/**
 * Thrown when logging in with a code from the authenticator app, or a backup code, that's wrong.
 * With `restart`, it can't be tried again: log in from the start, with the password.
 */
export class WrongCodeError extends Error {
	constructor(
		message: string,
		readonly restart = false
	) {
		super(message);
	}
}

export { TwoFactorRequiredError };

/** The server normalizes usernames to lowercase, so we do the same locally. */
export function normalizeUsername(username: string) {
	return username.trim().toLowerCase();
}

/**
 * Stores the user as known by the server in IndexedDB, keeping any local
 * preferences.
 */
async function storeServerUser(serverUser: ServerUser) {
	const existingUser = await db.users.get(serverUser.id);

	const user: User = {
		id: serverUser.id,
		username: serverUser.username,
		email: serverUser.email,
		publicKey: serverUser.publicKey,
		privateKey: decodeKey(serverUser.privateKey),
		salt: decodeKey(serverUser.salt),
		nonce: decodeKey(serverUser.nonce),
		kdfIterations: serverUser.kdfIterations,
		preferences: existingUser?.preferences ?? defaultPreferences
	};

	await db.users.put(user);
	return user;
}

function unlock(user: User, privateKey: Uint8Array, authKey: string) {
	storeUnlockedSession({ userId: user.id, privateKey, authKey });
	setLastUsername(user.username);
}

const kdfIterationsOf = (user: User) => user.kdfIterations ?? LEGACY_KDF_ITERATIONS;

/**
 * Unlocks an account that has been used on this device before, without
 * contacting the server. The password is verified by decrypting the private
 * key.
 */
async function unlockOffline(user: User | undefined, password: string, authKey: string) {
	if (!user) {
		throw new Error(
			"You're offline, and this account hasn't been used on this device before. Connect to the internet to log in."
		);
	}

	let privateKey: Uint8Array;
	try {
		privateKey = await decryptPrivateKey(
			user.privateKey,
			password,
			user.salt,
			user.nonce,
			kdfIterationsOf(user)
		);
	} catch {
		throw new Error('Invalid username or password');
	}

	unlock(user, privateKey, authKey);
	return user;
}

/**
 * Signs in with the auth key derived from the password. Accounts created
 * before that still have the password itself as their server password; they
 * are switched over to the auth key on their first login.
 */
async function signIn(username: string, password: string, authKey: string, localUser?: User) {
	try {
		await signInUsername(username, authKey);
		return;
	} catch (error) {
		if (error instanceof TwoFactorRequiredError) throw error;
		// Once this device has seen the account migrated, never send the actual password again.
		const isMigrated = localUser && kdfIterationsOf(localUser) >= KDF_ITERATIONS;
		if (isMigrated || !(error instanceof ApiError && error.status === 401)) {
			throw error;
		}
	}

	await signInUsername(username, password);
	await changePassword(password, authKey);
}

/**
 * Re-encrypts the private key with the current (stronger) key derivation settings. The password
 * stays the same, so the server keeps the other sessions.
 */
async function upgradePrivateKeyEncryption(
	user: User,
	privateKey: Uint8Array,
	password: string,
	authKey: string
) {
	const { encryptedKey, salt, nonce, iterations } = await encryptPrivateKey(privateKey, password);
	try {
		await changePasswordAndKey({
			currentAuthKey: authKey,
			newAuthKey: authKey,
			publicKey: user.publicKey,
			privateKey: encodeKey(encryptedKey),
			salt: encodeKey(salt),
			nonce: encodeKey(nonce),
			kdfIterations: iterations
		});
	} catch (error) {
		// Not fatal: the old encryption still works, and we'll try again on the next login.
		console.warn('Could not upgrade the private key encryption', error);
		return user;
	}

	const upgradedUser: User = {
		...user,
		privateKey: encryptedKey,
		salt,
		nonce,
		kdfIterations: iterations
	};
	await db.users.put(upgradedUser);
	return upgradedUser;
}

/** What the user should know after their keys were upgraded to X-Wing while logging in. */
export interface KeyUpgradeNotice {
	/** A new recovery key that replaced theirs, to show them, or null if they have none. */
	recoveryKey: string | null;
	/** How many MCP apps were disconnected, which they have to connect again; null if unknown. */
	appsDisconnected: number | null;
}

/**
 * Set when the account's keys were upgraded at login without a new recovery key. A new recovery
 * key is kept with `setPendingRecoveryKey` instead, so a reload doesn't lose it.
 */
let keyUpgradeNotice: KeyUpgradeNotice | null = null;

/**
 * What to tell the user about the upgrade of their keys at login. A new recovery key is told until
 * the user says they saved it ({@link confirmRecoveryKeySaved}), also after a reload; the rest once.
 */
export function takeKeyUpgradeNotice(): KeyUpgradeNotice | null {
	const pending = getPendingRecoveryKey();
	if (pending && !pending.unconfirmed) {
		return { recoveryKey: pending.recoveryKey, appsDisconnected: pending.appsDisconnected };
	}
	const notice = keyUpgradeNotice;
	keyUpgradeNotice = null;
	return notice;
}

/** The user saved the new recovery key that {@link takeKeyUpgradeNotice} told: it's forgotten. */
export function confirmRecoveryKeySaved() {
	setPendingRecoveryKey(null);
}

/**
 * Confirms a new recovery key that wasn't known to be taken (see `PendingRecoveryKey`), now that
 * the server's keys are known: shown if the account has the keys it unlocks, forgotten if not.
 */
function settlePendingRecoveryKey(serverPublicKey: string) {
	const pending = getPendingRecoveryKey();
	if (!pending?.unconfirmed) return;
	setPendingRecoveryKey(
		pending.publicKey === serverPublicKey ? { ...pending, unconfirmed: false } : null
	);
}

/**
 * Takes the keys another device upgraded the account to, which the password decrypts, unless that
 * device changed the password too.
 */
async function takeServerKeys(password: string) {
	const user = await storeServerUser(await fetchServerUser());
	settlePendingRecoveryKey(user.publicKey);
	try {
		return { user, privateKey: await decryptWithPassword(user, password) };
	} catch (error) {
		throw new Error('Your password was changed on another device. Log in with your new password.', {
			cause: error
		});
	}
}

/**
 * Upgrades an account from before X-Wing to an X-Wing key pair, which keeps its X25519 private
 * key to open what's still sealed to it (see `../keys/KeyUpkeep.ts`). The new private key is
 * encrypted with the password, and with a new recovery key if the user has one, as the old one
 * only unlocks the old private key: it's shown to the user after logging in.
 *
 * Not fatal: if it fails, the old keys still work, and it's tried again on the next login. If
 * another device upgraded the account meanwhile, that device's keys are taken. If it isn't known
 * whether it went through, e.g. when the response got lost, the server is asked: the new recovery
 * key mustn't get lost if the server took it, as the old one no longer works then.
 */
async function upgradeAccountKeys(
	user: User,
	privateKey: Uint8Array,
	password: string,
	authKey: string
): Promise<{ user: User; privateKey: Uint8Array }> {
	const upgraded = (await loadKeys()).upgradeKeyPair(privateKey);
	const publicKey = encodeKey(upgraded.publicKey);
	let sent = false;
	try {
		const [encrypted, recoveryKeyCreatedAt] = await Promise.all([
			encryptPrivateKey(upgraded.privateKey, password),
			fetchRecoveryKeyCreatedAt()
		]);
		const recoveryKey = recoveryKeyCreatedAt === null ? null : generateRecoveryKey();
		const sealedRecoveryKey =
			recoveryKey === null ? null : await sealWithRecoveryKey(upgraded.privateKey, recoveryKey);
		// Kept before it's sent, in case the response, or this page, gets lost on the way.
		if (recoveryKey) {
			setPendingRecoveryKey({ recoveryKey, appsDisconnected: null, publicKey, unconfirmed: true });
		}
		sent = true;
		const { appsDisconnected } = await upgradeKeyPair({
			currentAuthKey: authKey,
			publicKey,
			legacyPublicKey: encodeKey(upgraded.legacyPublicKey),
			privateKey: encodeKey(encrypted.encryptedKey),
			salt: encodeKey(encrypted.salt),
			nonce: encodeKey(encrypted.nonce),
			kdfIterations: encrypted.iterations,
			recoveryKey: sealedRecoveryKey
		});

		const upgradedUser: User = {
			...user,
			publicKey,
			privateKey: encrypted.encryptedKey,
			salt: encrypted.salt,
			nonce: encrypted.nonce,
			kdfIterations: encrypted.iterations
		};
		await db.users.put(upgradedUser);
		if (recoveryKey) {
			setPendingRecoveryKey({ recoveryKey, appsDisconnected, publicKey });
		} else {
			keyUpgradeNotice = { recoveryKey: null, appsDisconnected };
		}
		return { user: upgradedUser, privateKey: upgraded.privateKey };
	} catch (error) {
		if (error instanceof ApiError && error.code === 'KEYS_CHANGED') {
			// Upgraded on another device: its keys are on the server now.
			return takeServerKeys(password);
		}
		if (sent && !(error instanceof ApiError && error.status < 500)) {
			// It may have gone through, with only the response lost.
			let current: ServerUser;
			try {
				current = await fetchServerUser();
			} catch (fetchError) {
				// Still unknown: the new recovery key stays unconfirmed, for the next login to settle.
				console.warn('Could not tell whether the keys were upgraded', error, fetchError);
				return { user, privateKey };
			}
			settlePendingRecoveryKey(current.publicKey);
			if (current.publicKey === publicKey) {
				// It went through. Its MCP grants went too, but how many isn't known anymore.
				if (!getPendingRecoveryKey()) {
					keyUpgradeNotice = { recoveryKey: null, appsDisconnected: null };
				}
				return { user: await storeServerUser(current), privateKey: upgraded.privateKey };
			}
			if (current.publicKey !== user.publicKey) return takeServerKeys(password);
		} else {
			settlePendingRecoveryKey(user.publicKey);
		}
		console.warn('Could not upgrade the keys to X-Wing', error);
		return { user, privateKey };
	}
}

const decryptWithPassword = (user: User, password: string) =>
	decryptPrivateKey(user.privateKey, password, user.salt, user.nonce, kdfIterationsOf(user));

/**
 * Logs in with the server and unlocks the private key. Falls back to unlocking
 * the locally stored account when the server can't be reached.
 *
 * @throws {TwoFactorRequiredError} When the account needs a code from the authenticator app too:
 *   log in with {@link loginWithCode} then, within 10 minutes.
 */
export async function login(rawUsername: string, password: string) {
	const username = normalizeUsername(rawUsername);
	const localUser = await db.users.where('username').equals(username).first();
	const authKey = await deriveAuthKey(password, username);

	try {
		await signIn(username, password, authKey, localUser);
	} catch (error) {
		if (error instanceof OfflineError) {
			return unlockOffline(localUser, password, authKey);
		}
		throw error;
	}
	return unlockFromServer(password, authKey);
}

/**
 * Finishes logging in to an account with two-factor authentication, after {@link login} asked
 * for a code: one from the authenticator app, or a backup code.
 */
export async function loginWithCode(
	rawUsername: string,
	password: string,
	code: string,
	kind: 'totp' | 'backup'
) {
	const username = normalizeUsername(rawUsername);
	try {
		if (kind === 'totp') await verifyTotp(code.replace(/\s/g, ''));
		else await verifyBackupCode(code.trim().toLowerCase());
	} catch (error) {
		if (error instanceof ApiError) {
			if (error.code === 'INVALID_CODE' || error.code === 'INVALID_BACKUP_CODE') {
				throw new WrongCodeError(
					kind === 'totp' ? 'That code isn’t right.' : 'That backup code isn’t right.'
				);
			}
			if (
				error.code === 'INVALID_TWO_FACTOR_COOKIE' ||
				error.code === 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE'
			) {
				throw new WrongCodeError('That took too long, or too many tries. Log in again.', true);
			}
			if (error.status === 429) {
				throw new WrongCodeError(
					'Too many wrong codes. Wait a few minutes, then log in again.',
					true
				);
			}
		}
		throw error;
	}
	return unlockFromServer(password, await deriveAuthKey(password, username));
}

/**
 * Once signed in: decrypts the server's copy of the private key, and unlocks this device. An
 * account from before X-Wing is upgraded to it now, while the password is at hand.
 */
async function unlockFromServer(password: string, authKey: string) {
	let user = await storeServerUser(await fetchServerUser());
	let privateKey: Uint8Array = await decryptWithPassword(user, password);
	// From an upgrade on an earlier login in this tab that wasn't known to have gone through.
	settlePendingRecoveryKey(user.publicKey);
	if (isX25519PrivateKey(privateKey)) {
		// Encrypted with the current key derivation settings too.
		({ user, privateKey } = await upgradeAccountKeys(user, privateKey, password, authKey));
	} else if (kdfIterationsOf(user) < KDF_ITERATIONS) {
		user = await upgradePrivateKeyEncryption(user, privateKey, password, authKey);
	}

	unlock(user, privateKey, authKey);
	return user;
}

/**
 * Creates a new account. This requires a connection to the server.
 *
 * @param inviteCode Needed when registration is invite only.
 */
export async function register(rawUsername: string, password: string, inviteCode?: string) {
	return createAccount(rawUsername, password, inviteCode, await generateUserKeys());
}

/**
 * Creates a new account from a backup, with the backup's key pair, so its notes can be restored
 * into it (see `restoreBackup` in `../backup/Backup`). The password must be the one the backup
 * was made with, as its private key is encrypted with it. A backup of an account from before
 * X-Wing makes an account with an X-Wing key pair, which keeps the backup's X25519 key to open
 * what the backup has.
 */
export async function registerFromBackup(
	rawUsername: string,
	password: string,
	inviteCode: string | undefined,
	manifest: BackupManifest
) {
	const { user: backupUser } = manifest;
	let privateKey: Uint8Array;
	try {
		privateKey = await decryptPrivateKey(
			decodeKey(backupUser.privateKey),
			password,
			decodeKey(backupUser.salt),
			decodeKey(backupUser.nonce),
			backupUser.kdfIterations
		);
	} catch {
		throw new WrongPasswordError('That isn’t the password this backup was made with.');
	}
	const keys = await loadKeys();
	const publicKey = decodeKey(backupUser.publicKey);
	let derived: Uint8Array | null = null;
	try {
		derived = keys.publicKeyOf(privateKey);
	} catch {
		// Handled below.
	}
	if (!derived || !sameBytes(derived, publicKey)) {
		throw new Error('This backup is damaged: its keys don’t belong together.');
	}
	if (isX25519PrivateKey(privateKey)) {
		return createAccount(rawUsername, password, inviteCode, keys.upgradeKeyPair(privateKey));
	}
	return createAccount(rawUsername, password, inviteCode, {
		publicKey,
		privateKey,
		legacyPublicKey: keys.x25519PublicKeyOf(privateKey)
	});
}

async function createAccount(
	rawUsername: string,
	password: string,
	inviteCode: string | undefined,
	keys: { publicKey: Uint8Array; privateKey: Uint8Array; legacyPublicKey?: Uint8Array | null }
) {
	const username = normalizeUsername(rawUsername);
	const [{ encryptedKey, salt, nonce, iterations }, authKey] = await Promise.all([
		encryptPrivateKey(keys.privateKey, password),
		deriveAuthKey(password, username)
	]);
	const publicKey = encodeKey(keys.publicKey);
	// Accounts are identified by username, but Better Auth requires a unique email address.
	const email = `${crypto.randomUUID()}@example.com`;

	// Signing up also logs in to the new account, so log out of the current one first. A sync that's
	// still running has to end before that, or it could go on as the new account.
	if (getUnlockedSession()) {
		await logout();
		localUser.init(undefined);
	}
	await syncEngine.finished();

	const response = await signUpEmail(
		{
			email,
			name: '',
			username,
			password: authKey,
			publicKey,
			...(keys.legacyPublicKey && { legacyPublicKey: encodeKey(keys.legacyPublicKey) }),
			privateKey: encodeKey(encryptedKey),
			salt: encodeKey(salt),
			nonce: encodeKey(nonce),
			kdfIterations: iterations
		},
		inviteCode
	);

	const user: User = {
		id: response.user.id,
		username,
		email,
		publicKey,
		privateKey: encryptedKey,
		salt,
		nonce,
		kdfIterations: iterations,
		preferences: defaultPreferences
	};
	await db.users.add(user);

	unlock(user, keys.privateKey, authKey);
	return user;
}

/**
 * Changes the password of the logged-in user. This requires a connection to the server.
 *
 * The private key stays the same, so notes and shares are unaffected; it's only encrypted with
 * the new password instead. The server password, the auth key, changes along with it. Other
 * devices are logged out and have to log in with the new password; this one stays logged in.
 */
export async function changeAccountPassword(currentPassword: string, newPassword: string) {
	const session = getUnlockedSession();
	if (!session) throw new Error('Log in again to change your password.');

	// The server's copy, as this device's may be outdated. Decrypting it checks the password,
	// before anything is sent; the server checks it as well.
	const user = await storeServerUser(await fetchServerUser());
	if (user.id !== session.userId) throw new Error('Log in again to change your password.');
	let privateKey: Uint8Array;
	try {
		privateKey = await decryptPrivateKey(
			user.privateKey,
			currentPassword,
			user.salt,
			user.nonce,
			kdfIterationsOf(user)
		);
	} catch {
		throw new WrongPasswordError('The current password is wrong.');
	}

	const [currentAuthKey, newAuthKey, encrypted] = await Promise.all([
		deriveAuthKey(currentPassword, user.username),
		deriveAuthKey(newPassword, user.username),
		encryptPrivateKey(privateKey, newPassword)
	]);
	try {
		await changePasswordAndKey({
			currentAuthKey,
			newAuthKey,
			// Checked by the server: if another device upgraded the keys meanwhile, this would
			// replace the new private key with the one decrypted above.
			publicKey: user.publicKey,
			privateKey: encodeKey(encrypted.encryptedKey),
			salt: encodeKey(encrypted.salt),
			nonce: encodeKey(encrypted.nonce),
			kdfIterations: encrypted.iterations
		});
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') {
			throw new WrongPasswordError('The current password is wrong.');
		}
		if (error instanceof ApiError && error.code === 'KEYS_CHANGED') {
			throw new Error(
				'Your account’s encryption was upgraded on another device meanwhile. Try again.',
				{ cause: error }
			);
		}
		throw error;
	}

	await db.users.update(user.id, {
		privateKey: encrypted.encryptedKey,
		salt: encrypted.salt,
		nonce: encrypted.nonce,
		kdfIterations: encrypted.iterations
	});
	updateSessionAuthKey(newAuthKey);
}

/**
 * Locks the private key and ends the server session. When offline, the
 * server session simply stays around until it expires.
 */
export async function logout() {
	syncEngine.stop();
	clearUnlockedSession();
	try {
		await signOut();
	} catch (error) {
		console.warn('Could not end the server session', error);
	}
}

/**
 * Deletes the logged-in user's account for good: everything of theirs on the server, and then on
 * this device, which is logged out. This requires a connection to the server. The user's other
 * devices can't sync or log in anymore, but keep what they have, still encrypted.
 *
 * @returns Whether this device was cleared too. The account is gone either way.
 */
export async function deleteAccount(password: string): Promise<{ deviceCleared: boolean }> {
	const session = getUnlockedSession();
	if (!session) throw new Error('Log in again to delete your account.');
	// The server session may be another account's, e.g. one that logged in in another tab.
	const user = await fetchServerUser();
	if (user.id !== session.userId) throw new Error('Log in again to delete your account.');

	try {
		await deleteServerAccount(await deriveAuthKey(password, user.username));
	} catch (error) {
		if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') {
			throw new WrongPasswordError('The password is wrong.');
		}
		// If only the response got lost, the account is gone, and the session with it.
		const mayBeDeleted = !(error instanceof ApiError && error.status < 500);
		if (!mayBeDeleted || !(await isServerSessionGone())) throw error;
	}

	// A sync that's still running has to end first, or it could store something again.
	await logout();
	await syncEngine.finished();
	localUser.init(undefined);
	forgetLastUsername(user.username);
	try {
		await forgetUser(user.id);
		return { deviceCleared: true };
	} catch (error) {
		console.error('Could not clear this device', error);
		return { deviceCleared: false };
	}
}

/** Whether the server says there's no session anymore, rather than not answering. */
async function isServerSessionGone() {
	try {
		await fetchServerUser();
		return false;
	} catch (error) {
		return error instanceof ApiError && error.status === 401;
	}
}
