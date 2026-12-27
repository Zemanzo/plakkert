import { loadKeys, type Keys } from '#lib/keys.js';
import { ApiError, fetchOrOffline, OfflineError, request } from '../Api';
import { db } from '../Database';
import {
	fromBase64,
	prepareReseals,
	prepareRotation,
	prepareVersionReencryption,
	reencryptIfStale,
	resealIfX25519,
	type ResealItem,
	type RotationItem,
	type StoredNote,
	type StoredVersion
} from './KeyWork';

// Keeps a user's notes safe from quantum computers, in the background while they use the app:
// what the server lists (see `keyUpkeep` in `src/lib/server/keys.ts`), and what's on this device.
//
// - Note keys still sealed with X25519 are sealed again with X-Wing.
// - Notes whose key was ever sealed with X25519 get a new key, once everyone who has them has an
//   X-Wing key pair: their content was encrypted with a key a quantum computer could get at.
// - Their history is encrypted again with the new key.
// - The user's own tags for notes of others, and their synced settings, are encrypted again.
//
// Each step can fail, e.g. when a note changed meanwhile: then it's tried again the next time.

/** What the server says is left to do. */
interface Upkeep {
	reseal: ResealItem[];
	rotate: RotationItem[];
	versions: string[];
	waiting: number;
}

/** What one run did. */
export interface UpkeepResult {
	/**
	 * Whether something changed that a sync should take care of: on the server, for this device
	 * (and others) to take, or here, to send.
	 */
	changed: boolean;
	/** Whether the server listed as much as it lists at once, so there may be more. */
	more: boolean;
}

const json = (body: unknown): RequestInit => ({
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify(body)
});

const noteUrl = (noteId: string) => `/api/notes/${encodeURIComponent(noteId)}`;

/**
 * How many note keys to send sealed again in one request. Each is about 2 KB with X-Wing, along
 * with what it was, so this keeps a request well below the server's limit on its size.
 */
export const RESEAL_BATCH = 50;

/** Seals some of the user's note keys that are sealed with X25519 again. */
async function resealNoteKeys(keys: Keys, items: ResealItem[], privateKey: Uint8Array) {
	const noteKeys = prepareReseals(keys, items, privateKey);
	if (noteKeys.length === 0) return false;
	const response = await request('/api/user/keys/reseal', {
		method: 'POST',
		...json({ noteKeys })
	});
	const { resealed } = (await response.json()) as { resealed: number };
	return resealed > 0;
}

/**
 * Rotates a note's key.
 *
 * @returns Whether it was rotated. Not when it changed meanwhile: then it's for the next time.
 */
async function rotateNoteKey(keys: Keys, item: RotationItem, privateKey: Uint8Array) {
	const note = (await (await request(noteUrl(item.noteId))).json()) as StoredNote;
	const rotation = prepareRotation(keys, item, note, privateKey);
	if (!rotation) return false;
	const response = await fetchOrOffline(`${noteUrl(item.noteId)}/key`, {
		method: 'POST',
		...json(rotation.body)
	});
	if (response.ok) return true;
	// 409: the note, its tags or who has it changed meanwhile; 410: it was deleted.
	if (response.status !== 409 && response.status !== 410) {
		console.warn(`Could not rotate the key of note ${item.noteId}`, response.status);
	}
	return false;
}

/** Encrypts the history of a note of the user's that has versions from before its key changed. */
async function reencryptHistory(keys: Keys, noteId: string, privateKey: Uint8Array) {
	const note = (await (await request(noteUrl(noteId))).json()) as StoredNote;
	const keyGeneration = note.keyGeneration ?? 0;
	if (note.deletedAt || keyGeneration === 0) return false;
	const { versions } = (await (await request(`${noteUrl(noteId)}/versions`)).json()) as {
		versions: StoredVersion[];
	};
	const ring = keys.open(fromBase64(note.noteKey), privateKey).message;
	let changed = false;
	for (const batch of prepareVersionReencryption(keys, ring, keyGeneration, versions)) {
		const response = await fetchOrOffline(`${noteUrl(noteId)}/versions`, {
			method: 'PUT',
			...json(batch)
		});
		// 409: the key was rotated again meanwhile, so it's for the next time.
		if (!response.ok) break;
		changed = true;
	}
	return changed;
}

/**
 * Encrypts the user's tags for notes again where they were encrypted with an earlier key of the
 * note, before its key was rotated. They're sent on the next sync, as changed tags.
 */
async function reencryptOwnTags(keys: Keys, userId: string, privateKey: Uint8Array) {
	const noteKeys = await db.noteKeys
		.where({ userId })
		.filter((noteKey) => (noteKey.keyGeneration ?? 0) > 0 && !!noteKey.tags?.length)
		.toArray();
	let changed = 0;
	for (const noteKey of noteKeys) {
		try {
			const ring = keys.open(noteKey.encryptedKey, privateKey).message;
			const tags = reencryptIfStale(keys, noteKey.tags!, ring);
			if (!tags) continue;
			await db.transaction('rw', db.noteKeys, async () => {
				const row = db.noteKeys.where({ noteId: noteKey.noteId, userId });
				const current = await row.first();
				// Unless they changed meanwhile, or the key did.
				if (
					!current ||
					current.tagsUpdatedAt?.getTime() !== noteKey.tagsUpdatedAt?.getTime() ||
					current.encryptedKey.toBase64() !== noteKey.encryptedKey.toBase64()
				) {
					return;
				}
				await row.modify({
					tags,
					tagsUpdatedAt: new Date(
						Math.max(Date.now(), (noteKey.tagsUpdatedAt?.getTime() ?? 0) + 1)
					),
					tagsDirty: 1
				});
				changed++;
			});
		} catch (error) {
			console.warn(`Could not encrypt the tags for note ${noteKey.noteId} again`, error);
		}
	}
	return changed > 0;
}

/** Encrypts the user's synced settings again if they're sealed with X25519. Sent on the next sync. */
async function resealSettings(keys: Keys, userId: string, privateKey: Uint8Array) {
	const settings = await db.syncedSettings.get(userId);
	if (!settings) return false;
	let content: Uint8Array | null;
	try {
		content = resealIfX25519(keys, settings.content, privateKey);
	} catch (error) {
		console.warn('Could not encrypt the settings again', error);
		return false;
	}
	if (!content) return false;
	return db.transaction('rw', db.syncedSettings, async () => {
		const current = await db.syncedSettings.get(userId);
		if (current?.updatedAt.getTime() !== settings.updatedAt.getTime()) return false;
		await db.syncedSettings.put({
			userId,
			content,
			updatedAt: new Date(Math.max(Date.now(), settings.updatedAt.getTime() + 1)),
			dirty: 1
		});
		return true;
	});
}

/**
 * Does what's left to do, as far as it goes: see the top of this file.
 *
 * @returns What it did, to sync after, and whether to run again.
 * @throws When offline, or the server session ended, like syncing.
 */
export async function runKeyUpkeep(userId: string, privateKey: Uint8Array): Promise<UpkeepResult> {
	const keys = await loadKeys();
	const upkeep = (await (await request('/api/user/keys/upkeep')).json()) as Upkeep;
	let changed = false;
	/** Runs a step for one note, or a batch; a problem with it doesn't stop the others. */
	const attempt = async (what: string, step: () => Promise<boolean>) => {
		try {
			return await step();
		} catch (error) {
			if (error instanceof OfflineError) throw error;
			if (error instanceof ApiError && error.status === 401) throw error;
			console.warn(`Could not ${what}`, error);
			return false;
		}
	};

	for (let start = 0; start < upkeep.reseal.length; start += RESEAL_BATCH) {
		const batch = upkeep.reseal.slice(start, start + RESEAL_BATCH);
		const resealed = await attempt('seal note keys again', () =>
			resealNoteKeys(keys, batch, privateKey)
		);
		changed ||= resealed;
	}
	const historyToDo = new Set(upkeep.versions);
	for (const item of upkeep.rotate) {
		const rotated = await attempt(`rotate the key of note ${item.noteId}`, () =>
			rotateNoteKey(keys, item, privateKey)
		);
		if (rotated) historyToDo.add(item.noteId);
		changed ||= rotated;
	}
	for (const noteId of historyToDo) {
		const reencrypted = await attempt(`encrypt the history of note ${noteId} again`, () =>
			reencryptHistory(keys, noteId, privateKey)
		);
		changed ||= reencrypted;
	}
	if (await reencryptOwnTags(keys, userId, privateKey)) changed = true;
	if (await resealSettings(keys, userId, privateKey)) changed = true;

	return {
		changed,
		more:
			upkeep.reseal.length >= RESEAL_LIMIT ||
			upkeep.rotate.length >= NOTES_LIMIT ||
			upkeep.versions.length >= NOTES_LIMIT
	};
}

/** As many as the server lists at once (`UPKEEP_RESEAL_LIMIT` and `UPKEEP_NOTES_LIMIT` there). */
const RESEAL_LIMIT = 200;
const NOTES_LIMIT = 20;
