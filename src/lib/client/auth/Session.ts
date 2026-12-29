import { resolve } from '$app/paths';
import { decodeKey, encodeKey } from '../cryptography/PrivateKey';

const SESSION_STORAGE_KEY = 'plakkert_session';
const REMEMBERED_SESSION_STORAGE_KEY = 'plakkert_rememberedSession';
const LAST_USERNAME_STORAGE_KEY = 'plakkert_lastUsername';
const PENDING_RECOVERY_KEY_STORAGE_KEY = 'plakkert_pendingRecoveryKey';

/** How long a remembered session lasts, counting from when the app was last used. */
export const REMEMBERED_SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The user whose private key has been unlocked in this tab. Kept in session
 * storage, so it is forgotten when the tab is closed. With "Stay logged in",
 * it is also remembered in local storage, for other tabs and later visits.
 */
export interface UnlockedSession {
	userId: string;
	privateKey: Uint8Array;
	/** Lets the sync engine sign in again when the server session has expired. */
	authKey: string;
}

interface StoredSession {
	userId: string;
	privateKey: string;
	authKey: string;
}

interface RememberedSession extends StoredSession {
	/** Milliseconds since the epoch. */
	expiresAt: number;
}

const toStored = (session: UnlockedSession): StoredSession => ({
	userId: session.userId,
	privateKey: encodeKey(session.privateKey),
	authKey: session.authKey
});

function getRememberedSession(): StoredSession | null {
	const stored = localStorage.getItem(REMEMBERED_SESSION_STORAGE_KEY);
	if (!stored) return null;
	const session = JSON.parse(stored) as RememberedSession;
	if (session.expiresAt > Date.now()) return session;
	localStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY);
	return null;
}

export function getUnlockedSession(): UnlockedSession | null {
	try {
		const stored = sessionStorage.getItem(SESSION_STORAGE_KEY);
		const session = stored ? (JSON.parse(stored) as StoredSession) : getRememberedSession();
		if (!session) return null;
		const { userId, privateKey, authKey } = session;
		return { userId, privateKey: decodeKey(privateKey), authKey };
	} catch {
		return null;
	}
}

export function storeUnlockedSession(session: UnlockedSession) {
	sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(toStored(session)));
}

/**
 * Keeps the session in this tab, and with `remember`, also on this device for
 * another `REMEMBERED_SESSION_DAYS`. Otherwise, it's forgotten on this device,
 * once this tab is closed.
 */
export function keepUnlockedSession(session: UnlockedSession, remember: boolean) {
	storeUnlockedSession(session);
	try {
		if (remember) {
			localStorage.setItem(
				REMEMBERED_SESSION_STORAGE_KEY,
				JSON.stringify({
					...toStored(session),
					expiresAt: Date.now() + REMEMBERED_SESSION_DAYS * DAY_MS
				} satisfies RememberedSession)
			);
		} else {
			localStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY);
		}
	} catch {
		// Without local storage, the session is only kept in this tab.
	}
}

/**
 * Replaces the auth key of the unlocked session, wherever it's kept, e.g. after changing the
 * password, so the sync engine can still sign in with it.
 */
export function updateSessionAuthKey(authKey: string) {
	const replaceIn = (storage: Storage, key: string) => {
		const stored = storage.getItem(key);
		if (stored) storage.setItem(key, JSON.stringify({ ...JSON.parse(stored), authKey }));
	};
	replaceIn(sessionStorage, SESSION_STORAGE_KEY);
	try {
		replaceIn(localStorage, REMEMBERED_SESSION_STORAGE_KEY);
	} catch {
		// Then nothing was remembered either.
	}
}

export function clearUnlockedSession() {
	sessionStorage.removeItem(SESSION_STORAGE_KEY);
	sessionStorage.removeItem(PENDING_RECOVERY_KEY_STORAGE_KEY);
	try {
		localStorage.removeItem(REMEMBERED_SESSION_STORAGE_KEY);
	} catch {
		// Then nothing was remembered either.
	}
}

/**
 * A new recovery key that the user hasn't said they saved yet, with what else to tell them, e.g.
 * after their keys were upgraded at login: their old recovery key no longer works, so this one
 * mustn't get lost when the page reloads. Kept in this tab only, like the private key it unlocks.
 */
export interface PendingRecoveryKey {
	recoveryKey: string;
	/** How many MCP apps were disconnected along with it, or null if that isn't known. */
	appsDisconnected: number | null;
	/** The public key of the private key it unlocks. */
	publicKey: string;
	/**
	 * Set while it isn't known yet whether the server took it, e.g. when the response to the
	 * upgrade got lost: it's only shown once the account turns out to have `publicKey`.
	 */
	unconfirmed?: boolean;
}

export function getPendingRecoveryKey(): PendingRecoveryKey | null {
	try {
		const stored = sessionStorage.getItem(PENDING_RECOVERY_KEY_STORAGE_KEY);
		return stored ? (JSON.parse(stored) as PendingRecoveryKey) : null;
	} catch {
		return null;
	}
}

/** Whether there's a new recovery key to show, which the user hasn't said they saved yet. */
export function hasUnsavedRecoveryKey() {
	const pending = getPendingRecoveryKey();
	return !!pending && !pending.unconfirmed;
}

export function setPendingRecoveryKey(pending: PendingRecoveryKey | null) {
	if (pending) sessionStorage.setItem(PENDING_RECOVERY_KEY_STORAGE_KEY, JSON.stringify(pending));
	else sessionStorage.removeItem(PENDING_RECOVERY_KEY_STORAGE_KEY);
}

/** The last username that logged in on this device, to prefill the login form. */
export function getLastUsername() {
	try {
		return localStorage.getItem(LAST_USERNAME_STORAGE_KEY) ?? '';
	} catch {
		return '';
	}
}

export function setLastUsername(username: string) {
	try {
		localStorage.setItem(LAST_USERNAME_STORAGE_KEY, username);
	} catch {
		// Only a convenience, so it's fine if storage is unavailable.
	}
}

/** Forgets the last username, if it's this one, e.g. once the account is deleted. */
export function forgetLastUsername(username: string) {
	try {
		if (getLastUsername() === username) localStorage.removeItem(LAST_USERNAME_STORAGE_KEY);
	} catch {
		// Then it wasn't stored either.
	}
}

/**
 * Where to go after logging in, if not to the notes: only back to an MCP client's sign-in page,
 * so a link to the login page can't send the user anywhere else.
 */
export function afterLogin(next: string | null) {
	if (!next) return null;
	const url = new URL(next, location.origin);
	return url.origin === location.origin && url.pathname === resolve('/oauth/authorize')
		? url.pathname + url.search
		: null;
}
