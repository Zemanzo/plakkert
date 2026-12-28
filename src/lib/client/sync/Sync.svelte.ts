import { liveQuery } from 'dexie';
import { db, type Note, type NoteKey, type NotePermission, type NoteVersion } from '../Database';
import { ApiError, fetchOrOffline, OfflineError, request, toApiError } from '../Api';
import {
	forgetHistory,
	forgetOtherHistory,
	forgetUserHistory,
	getUnsentVersions,
	historyTables,
	keepVersion,
	markVersionsSent,
	thinOutAll
} from '../history/LocalHistory';
import { signInUsername } from '../auth/AuthApi';
import { getUnlockedSession } from '../auth/Session';
import { runKeyUpkeep } from '../keys/KeyUpkeep';
import {
	decryptNoteData,
	decryptNoteKey,
	encryptNote,
	publicKeyOf,
	reencryptForNoteKey
} from '../serialization/Serialize';
import { conflictCopy, tellAboutCopy } from './Conflicts';
import { mergeServerNote, mergeServerTags, type MergeAction, type TagsMergeAction } from './Merge';

/** `outdated-keys`: the account's keys were replaced on another device, so log in again here. */
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'signed-out' | 'outdated-keys' | 'error';

interface SyncUser {
	id: string;
	username: string;
}

/** A note as returned by the `/api/notes` endpoints. Binary fields are base64 encoded. */
interface ServerNote {
	id: string;
	owner: string;
	ownerUsername: string;
	content: string | null;
	noteKey: string;
	permissions: NotePermission;
	/** The user's own tags for the note, encrypted with the note key. */
	tags: string | null;
	tagsUpdatedAt: string | null;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
	/** Since when the owner keeps the note's history, or null when they don't. */
	historySince?: number | null;
	/** With a refused change: whether others have the note too. */
	shared?: boolean;
	/** How often the note's key was rotated: `noteKey` holds as many earlier keys, up to 7. */
	keyGeneration?: number;
}

/** The user's synced settings, as returned by the server. The content is base64 encoded. */
interface ServerSettings {
	content: string;
	updatedAt: string;
}

type ChooseTags = (
	local: NoteKey | undefined,
	server: { tagsUpdatedAt: Date | null }
) => TagsMergeAction;

/** How long to wait after a local change, so that a burst of edits is sent together. */
const SYNC_DELAY_MS = 1000;
/** How often to check for changes made on other devices. */
const SYNC_INTERVAL_MS = 60_000;
/** How often to check what's left to keep the notes safe from quantum computers. */
const KEY_UPKEEP_INTERVAL_MS = 10 * 60_000;

const isUnauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;

/**
 * Removes the user's access to a note from this device, e.g. after it was
 * unshared. The note itself is only removed when no other user on this device
 * has access to it.
 */
export async function forgetNote(noteId: string, userId: string) {
	await db.transaction('rw', db.notes, db.noteKeys, db.noteVersions, async () => {
		await db.noteKeys.where({ noteId, userId }).delete();
		await forgetUserHistory(userId, noteId);
		if ((await db.noteKeys.where({ noteId }).count()) === 0) {
			await db.notes.delete(noteId);
			await forgetHistory([noteId]);
		}
	});
}

/** The tables to change a note from the server in, along with its history on this device. */
const NOTE_TABLES = [db.noteKeys, ...historyTables];

const generationOf = (record: { keyGeneration?: number } | undefined) => record?.keyGeneration ?? 0;

/**
 * Whether the server has the same as this device, encrypted again after the note's key was
 * rotated: the same time, but a later key. What's here can still be decrypted, but the server's
 * is what gets sent from now on.
 */
const rotatedSince = (
	local: { keyGeneration?: number } | undefined,
	server: ServerNote,
	localTime: Date | undefined,
	serverTime: Date | null
) =>
	!!local &&
	generationOf(server) > generationOf(local) &&
	!!localTime &&
	localTime.getTime() === serverTime?.getTime();

/**
 * Stores the user's note key and permission, which can change when the owner reshares or the
 * note's key is rotated or sealed again, and their tags for the note if the server has newer ones.
 */
async function updateAccess(
	serverNote: ServerNote,
	userId: string,
	chooseTags: ChooseTags = mergeServerTags
) {
	const noteKey = await db.noteKeys.where({ noteId: serverNote.id, userId }).first();
	const tagsUpdatedAt = serverNote.tagsUpdatedAt ? new Date(serverNote.tagsUpdatedAt) : null;
	const takeTags =
		chooseTags(noteKey, { tagsUpdatedAt }) === 'take-server' ||
		(!noteKey?.tagsDirty &&
			rotatedSince(noteKey, serverNote, noteKey?.tagsUpdatedAt, tagsUpdatedAt));
	const serverTags =
		takeTags && tagsUpdatedAt
			? {
					tags: serverNote.tags ? Uint8Array.fromBase64(serverNote.tags) : undefined,
					tagsUpdatedAt,
					tagsDirty: 0 as const
				}
			: {};
	const keyGeneration = generationOf(serverNote);

	if (!noteKey) {
		await db.noteKeys.put({
			id: crypto.randomUUID(),
			noteId: serverNote.id,
			userId,
			encryptedKey: Uint8Array.fromBase64(serverNote.noteKey),
			permission: serverNote.permissions,
			keyGeneration,
			...serverTags
		});
		return;
	}
	const keyChanged =
		noteKey.encryptedKey.toBase64() !== serverNote.noteKey ||
		generationOf(noteKey) !== keyGeneration;
	if (noteKey.permission !== serverNote.permissions || keyChanged || 'tags' in serverTags) {
		await db.noteKeys.where({ noteId: serverNote.id, userId }).modify({
			permission: serverNote.permissions,
			...(keyChanged && {
				encryptedKey: Uint8Array.fromBase64(serverNote.noteKey),
				keyGeneration
			}),
			...serverTags
		});
	}
}

async function applyServerNote(
	serverNote: ServerNote,
	userId: string,
	choose: (
		local: Note<Uint8Array> | undefined,
		server: { updatedAt: Date; deletedAt: Date | null; permissions: NotePermission }
	) => MergeAction = mergeServerNote
) {
	const createdAt = new Date(serverNote.createdAt);
	const updatedAt = new Date(serverNote.updatedAt);
	const deletedAt = serverNote.deletedAt ? new Date(serverNote.deletedAt) : null;
	const historySince = serverNote.historySince ?? null;
	const local = await db.notes.get(serverNote.id);
	let action = choose(local, { updatedAt, deletedAt, permissions: serverNote.permissions });
	if (
		action === 'keep-local' &&
		local &&
		!local.dirty &&
		!local.deletedAt &&
		rotatedSince(
			await db.noteKeys.where({ noteId: serverNote.id, userId }).first(),
			serverNote,
			local.updatedAt,
			updatedAt
		)
	) {
		action = 'take-server';
	}

	if (action === 'delete-local') {
		await db.noteKeys.where({ noteId: serverNote.id }).delete();
		await forgetHistory([serverNote.id]);
		await db.notes.update(serverNote.id, {
			data: new Uint8Array(),
			deletedAt: deletedAt ?? updatedAt,
			updatedAt,
			dirty: 0
		});
		return;
	}
	// Deleted on the server and locally, or a local deletion that still has to be pushed. (One
	// that was pushed comes back with `take-server`, when a backup brought the note back.)
	if (deletedAt || (local?.deletedAt && action !== 'take-server')) return;

	if (action === 'take-server' && serverNote.content !== null) {
		// A change that wasn't sent yet loses to a newer one from elsewhere. It stays in the history,
		// so it can be brought back.
		if (local?.dirty) await keepVersion(local, userId, new Date(), 'always');
		await db.notes.put({
			id: serverNote.id,
			ownerId: serverNote.owner,
			ownerUsername: serverNote.ownerUsername,
			data: Uint8Array.fromBase64(serverNote.content),
			createdAt,
			updatedAt,
			dirty: 0,
			historySince
		});
	} else if (
		local &&
		(local.ownerUsername !== serverNote.ownerUsername ||
			(local.historySince ?? null) !== historySince)
	) {
		await db.notes.update(serverNote.id, { ownerUsername: serverNote.ownerUsername, historySince });
	}
	// The owner turned history off, or off and on again: what was kept before goes.
	if ((local?.historySince ?? null) !== historySince) {
		await forgetOtherHistory(serverNote.id, historySince);
	}
	await updateAccess(serverNote, userId);
}

/**
 * Clears the dirty flag. If the note was changed again while it was being sent, that change is
 * still to be sent, and was made to what the server has now.
 */
async function markSynced(note: Note<Uint8Array>) {
	await db.transaction('rw', db.notes, async () => {
		const current = await db.notes.get(note.id);
		if (!current) return;
		if (current.updatedAt.getTime() === note.updatedAt.getTime()) {
			await db.notes.update(note.id, { dirty: 0, base: undefined, sentAt: undefined });
		} else if (current.dirty && current.sentAt?.includes(note.updatedAt.getTime())) {
			await db.notes.update(note.id, {
				base: { updatedAt: note.updatedAt, data: note.data },
				sentAt: undefined
			});
		}
	});
}

/** More versions than this were hardly sent without a response to any of them. */
const MAX_SENT_AT = 100;

/**
 * Remembers which versions of the notes are about to be sent, in case the server stores one but
 * its response is lost: then that isn't taken for a change from elsewhere.
 */
async function rememberSent(notes: Note<Uint8Array>[]) {
	await db.transaction('rw', db.notes, async () => {
		for (const { id, updatedAt } of notes) {
			const current = await db.notes.get(id);
			const sentAt = current?.sentAt ?? [];
			if (!current?.dirty || current.base === undefined) continue;
			if (sentAt.includes(updatedAt.getTime())) continue;
			await db.notes.update(id, {
				sentAt: [...sentAt, updatedAt.getTime()].slice(-MAX_SENT_AT)
			});
		}
	});
}

/**
 * Handles the server refusing a change to a note, as it has another version than the one the change
 * was made to: merges the two, to send that instead. What doesn't fit together is kept in a copy.
 *
 * @returns Whether there's something to send (again).
 */
async function resolveConflict(noteId: string, serverNote: ServerNote, userId: string) {
	const serverAt = new Date(serverNote.updatedAt);
	const serverTime = serverAt.getTime();
	// Nothing can be awaited in a transaction but the database, so the note may be changed here
	// while it's being merged: then again.
	for (;;) {
		const local = await db.notes.get(noteId);
		const isUnchanged = async () =>
			(await db.notes.get(noteId))?.updatedAt.getTime() === local?.updatedAt.getTime();

		if (!local?.dirty || local.deletedAt || local.base === undefined || !serverNote.content) {
			// Changed by an app from before `base`: the last change wins, unless the note was edited
			// again in the meantime, in which case that newer edit is pushed next time.
			await db.transaction('rw', NOTE_TABLES, async () =>
				applyServerNote(serverNote, userId, (current, server) =>
					current && (current.deletedAt || current.updatedAt > server.updatedAt)
						? 'keep-local'
						: 'take-server'
				)
			);
			return false;
		}

		const content = Uint8Array.fromBase64(serverNote.content);
		const base = { updatedAt: serverAt, data: content };
		if (local.base?.updatedAt.getTime() === serverTime || local.sentAt?.includes(serverTime)) {
			// Nothing changed elsewhere: the server has the version this change was made to, but its
			// key was rotated, or it's one that was sent from here.
			const isSame = local.updatedAt.getTime() === serverTime;
			const done = await db.transaction('rw', NOTE_TABLES, async () => {
				if (!(await isUnchanged())) return false;
				await db.notes.update(
					noteId,
					isSame
						? { data: content, dirty: 0, base: undefined, sentAt: undefined }
						: { base, sentAt: undefined }
				);
				await updateAccess(serverNote, userId);
				return true;
			});
			if (done) return !isSame;
			continue;
		}

		const privateKey = getUnlockedSession()?.privateKey;
		if (!privateKey) throw new Error('The account is locked');
		const ring = await decryptNoteKey(Uint8Array.fromBase64(serverNote.noteKey), privateKey);
		const [mine, theirs, original] = await Promise.all([
			decryptNoteData(local.data, ring),
			decryptNoteData(content, ring),
			// Encrypted with a key that's so old that it isn't kept anymore: then they can't be merged.
			local.base ? decryptNoteData(local.base.data, ring).catch(() => null) : null
		]);
		// Loaded when it's needed: it brings the editor along, which other pages do without.
		const { mergeNoteData } = await import('../note/MergeNotes');
		// The last change is preferred, but text of someone else's isn't taken out of a shared note.
		const isShared = serverNote.shared ?? serverNote.owner !== userId;
		const prefer = !isShared && local.updatedAt > serverAt ? 'mine' : 'theirs';
		const { data, leftOut } = mergeNoteData(original, mine, theirs, prefer);
		const copy = leftOut && (await conflictCopy(leftOut, userId, noteId, ring));
		const isTheirs = data === theirs;
		const encrypted = isTheirs ? content : (await encryptNote(data, ring)).encryptedData;
		const updatedAt = isTheirs
			? serverAt
			: new Date(Math.max(Date.now(), serverTime + 1, local.updatedAt.getTime() + 1));

		const done = await db.transaction('rw', NOTE_TABLES, async () => {
			if (!(await isUnchanged())) return false;
			// Both stay in the history as they were, in case the merge isn't what the user wants.
			await keepVersion(local, userId, updatedAt, 'always');
			if (!isTheirs) {
				await keepVersion({ ...local, ...base }, userId, updatedAt, 'always');
			}
			await db.notes.update(noteId, {
				data: encrypted,
				updatedAt,
				...(isTheirs
					? { dirty: 0, base: undefined, sentAt: undefined }
					: { dirty: 1, base, sentAt: undefined })
			});
			await updateAccess(serverNote, userId);
			if (copy) {
				await db.notes.add(copy.note);
				await db.noteKeys.add(copy.key);
			}
			return true;
		});
		if (!done) continue;
		if (copy) tellAboutCopy();
		return !isTheirs || copy !== null;
	}
}

/** What the server responded to an update of a note or its tags: the status, and the body. */
interface PushOutcome {
	status: number;
	body: unknown;
}

const errorMessage = (body: unknown) =>
	(body as { message?: string } | null)?.message ?? 'Something went wrong';

/**
 * Handles what the server responded to an update of a note.
 *
 * @returns Whether there's something to send again.
 */
async function applyNoteOutcome(
	note: Note<Uint8Array>,
	userId: string,
	{ status, body }: PushOutcome
): Promise<boolean> {
	if (status === 200) {
		await markSynced(note);
	} else if (status === 409) {
		return resolveConflict(note.id, body as ServerNote, userId);
	} else if (status === 410) {
		// Deleted on another device.
		await db.transaction('rw', NOTE_TABLES, async () =>
			applyServerNote(body as ServerNote, userId)
		);
	} else if (status === 403) {
		// The owner made the note view-only. Drop the local edit, and take the server version.
		const serverNote = (await (
			await request(`/api/notes/${encodeURIComponent(note.id)}`)
		).json()) as ServerNote;
		await db.transaction('rw', NOTE_TABLES, async () =>
			applyServerNote(serverNote, userId, () => 'take-server')
		);
	} else if (status === 404 && note.ownerId !== userId) {
		// The note is no longer shared with this user.
		await forgetNote(note.id, userId);
	} else {
		throw new ApiError(errorMessage(body), status);
	}
	return false;
}

/** Handles what the server responded to deleting a note. */
async function applyDeletionOutcome(note: Note<Uint8Array>, { status, body }: PushOutcome) {
	// 404: the note was deleted before it ever reached the server.
	if (status === 200 || status === 204 || status === 404) {
		await markSynced(note);
	} else {
		throw new ApiError(errorMessage(body), status);
	}
}

/** Clears the tags' dirty flag, unless they were changed again while they were being sent. */
async function markTagsSynced(noteKey: NoteKey) {
	await db.transaction('rw', db.noteKeys, async () => {
		const current = await db.noteKeys
			.where({ noteId: noteKey.noteId, userId: noteKey.userId })
			.first();
		if (current?.tagsUpdatedAt?.getTime() === noteKey.tagsUpdatedAt?.getTime()) {
			await db.noteKeys
				.where({ noteId: noteKey.noteId, userId: noteKey.userId })
				.modify({ tagsDirty: 0 });
		}
	});
}

/** Handles what the server responded to an update of the user's tags for a note. */
async function applyTagsOutcome(noteKey: NoteKey, userId: string, { status, body }: PushOutcome) {
	if (status === 200) {
		await markTagsSynced(noteKey);
	} else if (status === 409) {
		// The server has tags that are at least as new; take them, unless they were changed again
		// in the meantime, in which case those are pushed next time.
		await db.transaction('rw', NOTE_TABLES, async () =>
			updateAccess(body as ServerNote, userId, (local, server) =>
				local?.tagsUpdatedAt && server.tagsUpdatedAt && local.tagsUpdatedAt > server.tagsUpdatedAt
					? 'keep-local'
					: 'take-server'
			)
		);
	} else if (status === 410) {
		// The note was deleted, so its tags don't matter anymore.
		await db.transaction('rw', NOTE_TABLES, async () =>
			applyServerNote(body as ServerNote, userId)
		);
	} else if (status === 404) {
		const note = await db.notes.get(noteKey.noteId);
		// An own note that hasn't reached the server yet; its tags are sent once it has.
		if (note?.ownerId === userId) return;
		await forgetNote(noteKey.noteId, userId);
	} else {
		throw new ApiError(errorMessage(body), status);
	}
}

/** Returns the user's notes whose tags changed locally and haven't been sent yet. */
function getPushableTags(userId: string) {
	return db.noteKeys
		.where('tagsDirty')
		.equals(1)
		.filter((noteKey) => noteKey.userId === userId)
		.toArray();
}

/**
 * Returns the notes with local changes that this user can send: edits to notes
 * they may edit, and deletions of notes they own.
 */
async function getPushableNotes(userId: string) {
	const [dirtyNotes, noteKeys] = await Promise.all([
		db.notes.where('dirty').equals(1).toArray(),
		db.noteKeys.where({ userId }).toArray()
	]);
	const editableNoteIds = new Set(
		noteKeys.filter((noteKey) => noteKey.permission !== 'view').map((noteKey) => noteKey.noteId)
	);
	return dirtyNotes.filter((note) =>
		note.deletedAt ? note.ownerId === userId : editableNoteIds.has(note.id)
	);
}

/** At most this many notes are sent in one request, as the server allows. */
const BATCH_MAX_NOTES = 100;
/** And at most about this much, well below the server's limit on the size of a request. */
const BATCH_MAX_BYTES = 256 * 1024;

/** A note and/or its tags to send, or a deletion, and what was sent, to handle the outcome with. */
interface PushItem {
	id: string;
	deletion?: Note<Uint8Array>;
	note?: { local: Note<Uint8Array>; body: Record<string, unknown> };
	tags?: { local: NoteKey; body: Record<string, unknown> };
	/** Versions this device kept for the note's history. */
	versions?: { local: NoteVersion[]; body: Record<string, unknown>[] };
	/** Roughly how many bytes it adds to the request. */
	size: number;
}

/**
 * Makes sure what's sent is encrypted with a note's current key. What was encrypted on this device
 * before the note's key was rotated (on another device, or by its owner) still has an earlier key,
 * which the server refuses: that's encrypted again, with the key ring opened once per note.
 */
function encryptionUpdater() {
	const privateKey = getUnlockedSession()?.privateKey;
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, never rendered
	const rings = new Map<string, Promise<Uint8Array | null>>();
	const ringOf = (noteKey: NoteKey) => {
		let ring = rings.get(noteKey.noteId);
		if (!ring) {
			ring = privateKey
				? decryptNoteKey(noteKey.encryptedKey, privateKey).catch(() => null)
				: Promise.resolve(null);
			rings.set(noteKey.noteId, ring);
		}
		return ring;
	};
	return async (data: Uint8Array, noteKey: NoteKey | undefined) => {
		// Before the first rotation, there's only the one key to encrypt with.
		if (!noteKey || generationOf(noteKey) === 0) return data;
		const ring = await ringOf(noteKey);
		if (!ring) return data;
		try {
			return await reencryptForNoteKey(data, ring);
		} catch {
			// Sent as it is; the server tells if that won't do.
			return data;
		}
	};
}

/** What to send for the given changes to notes, tags and their history. */
async function getPushItems(
	userId: string,
	notes: Note<Uint8Array>[],
	noteKeys: NoteKey[],
	versions: NoteVersion[] = []
) {
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local, never rendered
	const items = new Map<string, PushItem>();
	const itemFor = (id: string) => {
		let item = items.get(id);
		if (!item) items.set(id, (item = { id, size: 0 }));
		return item;
	};

	const ownKeys = new Map(
		(await db.noteKeys.where({ userId }).toArray()).map((noteKey) => [noteKey.noteId, noteKey])
	);
	const withCurrentKey = encryptionUpdater();
	for (const note of notes) {
		if (note.deletedAt) {
			itemFor(note.id).deletion = note;
			itemFor(note.id).size += 100;
			continue;
		}
		const ownKey = ownKeys.get(note.id);
		const content = (await withCurrentKey(note.data, ownKey)).toBase64();
		const item = itemFor(note.id);
		item.note = {
			local: note,
			body: {
				content,
				// Only used when the note doesn't exist on the server yet.
				noteKey: ownKey?.encryptedKey.toBase64(),
				keyGeneration: generationOf(ownKey),
				createdAt: note.createdAt.getTime(),
				updatedAt: note.updatedAt.getTime(),
				// Left out for changes by an app from before this.
				baseUpdatedAt: note.base === null ? null : note.base?.updatedAt.getTime()
			}
		};
		item.size += content.length + 200;
	}
	// Sent along with the note if that changed too. The server stores the note first, so a new
	// note exists by the time its tags are stored.
	for (const noteKey of noteKeys) {
		const tags = noteKey.tags ? (await withCurrentKey(noteKey.tags, noteKey)).toBase64() : '';
		const item = itemFor(noteKey.noteId);
		item.tags = {
			local: noteKey,
			body: {
				tags,
				updatedAt: noteKey.tagsUpdatedAt?.getTime() ?? Date.now(),
				keyGeneration: generationOf(noteKey)
			}
		};
		item.size += tags.length + 100;
	}
	// After the note too, so it exists by then if it's new.
	for (const version of versions) {
		const ownKey = ownKeys.get(version.noteId);
		const content = (await withCurrentKey(version.data, ownKey)).toBase64();
		const item = itemFor(version.noteId);
		item.versions ??= { local: [], body: [] };
		item.versions.local.push(version);
		item.versions.body.push({
			content,
			updatedAt: version.updatedAt.getTime(),
			since: version.since,
			keyGeneration: generationOf(ownKey)
		});
		item.size += content.length + 100;
	}
	return [...items.values()];
}

/** Splits the items into requests that aren't too big. A big note is sent on its own. */
function inBatches(items: PushItem[]) {
	const batches: PushItem[][] = [];
	let batch: PushItem[] = [];
	let size = 0;
	for (const item of items) {
		if (
			batch.length >= BATCH_MAX_NOTES ||
			(batch.length > 0 && size + item.size > BATCH_MAX_BYTES)
		) {
			batches.push(batch);
			batch = [];
			size = 0;
		}
		batch.push(item);
		size += item.size;
	}
	if (batch.length > 0) batches.push(batch);
	return batches;
}

/** Runs one push. On failure, keeps going, so one problematic note doesn't block the others. */
type Attempt = (noteId: string, push: () => Promise<void>) => Promise<void>;

/**
 * Sends a batch of notes and tags, and handles what the server responded for each.
 *
 * @returns Whether some have something to send again, as they were merged.
 */
async function pushBatch(batch: PushItem[], userId: string, attempt: Attempt) {
	let again = false;
	await rememberSent(batch.flatMap(({ note }) => (note ? [note.local] : [])));
	const response = await fetchOrOffline('/api/notes/batch', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			notes: batch.map(({ id, note, tags, versions, deletion }) =>
				deletion
					? { id, delete: true }
					: { id, note: note?.body, tags: tags?.body, versions: versions?.body }
			)
		})
	});
	if (!response.ok) throw await toApiError(response);
	const { results } = (await response.json()) as {
		results: {
			id: string;
			note?: PushOutcome;
			tags?: PushOutcome;
			deleted?: PushOutcome;
			versions?: { status: number }[];
		}[];
	};

	// Versions are only sent once, whatever the server made of them: it refuses them when the
	// owner doesn't keep history, or when the user may only view the note, and then they stay on
	// this device only. That also means versions the server thinned out never come back.
	const answered = batch.flatMap(
		({ versions }, i) => versions?.local.filter((_, j) => results[i]?.versions?.[j]) ?? []
	);
	if (answered.length > 0) await markVersionsSent(answered);

	// What was stored is marked as synced all at once. Every transaction updates the notes that
	// are shown, which would take long for hundreds of them one by one.
	const isDone = (outcome?: PushOutcome) => !!outcome && [200, 204, 404].includes(outcome.status);
	await db.transaction('rw', db.notes, db.noteKeys, async () => {
		for (const [i, { note, tags, deletion }] of batch.entries()) {
			if (deletion && isDone(results[i]?.deleted)) await markSynced(deletion);
			if (note && results[i]?.note?.status === 200) await markSynced(note.local);
			if (tags && results[i]?.tags?.status === 200) await markTagsSynced(tags.local);
		}
	});
	for (const [i, { id, note, tags, deletion }] of batch.entries()) {
		const result = results[i];
		if (deletion && result?.deleted && !isDone(result.deleted)) {
			const outcome = result.deleted;
			await attempt(id, () => applyDeletionOutcome(deletion, outcome));
		}
		if (note && result?.note && result.note.status !== 200) {
			const outcome = result.note;
			await attempt(id, async () => {
				if (await applyNoteOutcome(note.local, userId, outcome)) again = true;
			});
		}
		if (tags && result?.tags && result.tags.status !== 200) {
			const outcome = result.tags;
			await attempt(id, () => applyTagsOutcome(tags.local, userId, outcome));
		}
	}
	return again;
}

/**
 * Sends all local changes to the server in batches, which is much faster than
 * one by one when there are many, e.g. after an import.
 *
 * @param rounds How often to send what was merged with changes from elsewhere. Only if yet another
 *   change comes in between does that take more than one; what's left is for the next sync.
 * @returns Whether every change was sent.
 */
async function pushChanges(userId: string, rounds = 3): Promise<boolean> {
	let succeeded = true;
	let again = false;
	const attempt: Attempt = async (noteId, push) => {
		try {
			await push();
		} catch (error) {
			if (error instanceof OfflineError || isUnauthorized(error)) throw error;
			// It stays dirty and is retried on the next sync.
			console.error(`Failed to sync note ${noteId}`, error);
			succeeded = false;
		}
	};

	const [notes, noteKeys, versions] = await Promise.all([
		getPushableNotes(userId),
		getPushableTags(userId),
		getUnsentVersions(userId)
	]);
	const items = await getPushItems(userId, notes, noteKeys, versions);
	for (const batch of inBatches(items)) {
		await attempt(batch[0].id, async () => {
			if (await pushBatch(batch, userId, attempt)) again = true;
		});
	}
	if (again && rounds > 0) return (await pushChanges(userId, rounds - 1)) && succeeded;
	return succeeded;
}

/** Stores the settings from the server, unless the local ones are newer (and still to be sent). */
async function applyServerSettings(userId: string, server: ServerSettings) {
	const updatedAt = new Date(server.updatedAt);
	const local = await db.syncedSettings.get(userId);
	if (local && local.updatedAt >= updatedAt) return;
	await db.syncedSettings.put({
		userId,
		content: Uint8Array.fromBase64(server.content),
		updatedAt,
		dirty: 0
	});
}

/** Sends the user's settings, if they changed. */
async function pushSettings(userId: string) {
	const local = await db.syncedSettings.get(userId);
	if (!local?.dirty) return;
	const response = await fetchOrOffline('/api/user/settings', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			content: local.content.toBase64(),
			updatedAt: local.updatedAt.getTime()
		})
	});
	if (response.ok || response.status === 409) {
		const body = response.ok ? null : ((await response.json()) as ServerSettings);
		await db.transaction('rw', db.syncedSettings, async () => {
			// Unless they were changed again while being sent; then those changes are sent next time.
			const current = await db.syncedSettings.get(userId);
			if (current?.updatedAt.getTime() !== local.updatedAt.getTime()) return;
			if (!body) {
				await db.syncedSettings.update(userId, { dirty: 0 });
				return;
			}
			// 409: the server has settings that are at least as new, so take them.
			await db.syncedSettings.put({
				userId,
				content: Uint8Array.fromBase64(body.content),
				updatedAt: new Date(body.updatedAt),
				dirty: 0
			});
		});
	} else {
		throw await toApiError(response);
	}
}

/** Number of notes with changes (to their content or tags) that haven't been sent yet, plus one
 * if the settings changed. */
async function countPendingChanges(userId: string) {
	const [notes, noteKeys, settings] = await Promise.all([
		getPushableNotes(userId),
		getPushableTags(userId),
		db.syncedSettings.get(userId)
	]);
	const noteIds = new Set([...notes.map((note) => note.id), ...noteKeys.map((key) => key.noteId)]);
	return noteIds.size + (settings?.dirty ? 1 : 0);
}

/**
 * Applies the changes made on the server since the last pull, e.g. from other
 * devices. The first time on a device, that's all notes.
 */
async function pullChanges(userId: string) {
	const state = await db.syncState.get(userId);
	const response = await request(
		state ? `/api/notes/changes?since=${state.cursor}` : '/api/notes/changes'
	);
	const {
		notes: serverNotes,
		ids,
		cursor,
		settings,
		history = null
	} = (await response.json()) as {
		notes: ServerNote[];
		ids: string[];
		cursor: number;
		/** Only when they changed. */
		settings?: ServerSettings | null;
		/** Since when the user keeps the history of their notes, or null when they don't. */
		history?: number | null;
	};

	// The cursor is only stored along with the changes, so none can be skipped.
	const tables = [...NOTE_TABLES, db.syncedSettings];
	await db.transaction('rw', tables, async () => {
		if (settings) await applyServerSettings(userId, settings);

		for (const serverNote of serverNotes) {
			await applyServerNote(serverNote, userId);
		}

		// Notes of others that the server no longer lists were unshared, or the user removed them
		// on another device. (Own notes that haven't been pushed yet aren't listed either.)
		const serverNoteIds = new Set(ids);
		for (const noteKey of await db.noteKeys.where({ userId }).toArray()) {
			if (serverNoteIds.has(noteKey.noteId)) continue;
			const note = await db.notes.get(noteKey.noteId);
			if (note?.ownerId === userId) continue;
			await forgetNote(noteKey.noteId, userId);
		}
		// History was turned off, maybe on another device: nothing of it is kept here either, also
		// of notes others shared, which follow their owner's setting but the user's too.
		if (history === null && state?.historySince !== null) await forgetUserHistory(userId);
		await db.syncState.put({ userId, cursor, historySince: history });
	});
}

/**
 * Keeps the notes in IndexedDB in sync with the server. All note changes are
 * made locally first; this sends them to the server in the background and
 * pulls in changes from other devices, whenever there is a connection.
 */
class SyncEngine {
	status = $state<SyncStatus>('idle');
	/** Number of notes with changes that haven't reached the server yet. */
	pendingChanges = $state(0);
	/**
	 * When changes from the server were last applied in this session. Until then, the local
	 * notes may be outdated, e.g. a note that is still trashed here may be restored elsewhere.
	 */
	lastPulledAt = $state<Date | null>(null);

	#user: SyncUser | null = null;
	#running: Promise<void> | null = null;
	#rerun = false;
	#timeout: ReturnType<typeof setTimeout> | undefined;
	#stopListening: (() => void) | null = null;
	/** Set when the server rejected the stored auth key, so we don't keep retrying. */
	#signInRejected = false;
	/** The key upkeep that's running, when it last ran, and whether it has more to do right away. */
	#upkeep: Promise<void> | null = null;
	#upkeepAt = 0;
	#upkeepMore = false;

	start(user: SyncUser) {
		if (this.#user?.id === user.id) return;
		this.stop();
		this.#user = user;
		this.#signInRejected = false;
		this.#upkeepAt = 0;

		const pending = liveQuery(() => countPendingChanges(user.id)).subscribe(
			(count) => (this.pendingChanges = count)
		);
		const syncNow = () => void this.syncNow();
		const onVisibilityChange = () => {
			if (document.visibilityState === 'visible') syncNow();
		};
		window.addEventListener('online', syncNow);
		document.addEventListener('visibilitychange', onVisibilityChange);
		const interval = setInterval(syncNow, SYNC_INTERVAL_MS);

		this.#stopListening = () => {
			pending.unsubscribe();
			window.removeEventListener('online', syncNow);
			document.removeEventListener('visibilitychange', onVisibilityChange);
			clearInterval(interval);
		};

		syncNow();
	}

	stop() {
		this.#stopListening?.();
		this.#stopListening = null;
		clearTimeout(this.#timeout);
		this.#user = null;
		this.status = 'idle';
		this.pendingChanges = 0;
		this.lastPulledAt = null;
	}

	/** Waits for a sync that's still running, as one isn't interrupted by {@link stop}. */
	async finished() {
		await this.#running;
		await this.#upkeep;
	}

	/** Syncs shortly after a local change. */
	requestSync() {
		clearTimeout(this.#timeout);
		this.#timeout = setTimeout(() => void this.syncNow(), SYNC_DELAY_MS);
	}

	/** Syncs right away, also retrying a sign-in that was rejected before. */
	retry() {
		this.#signInRejected = false;
		return this.syncNow();
	}

	async syncNow(): Promise<void> {
		if (!this.#user) return;
		if (this.#running) {
			this.#rerun = true;
			return this.#running;
		}

		this.#running = this.#sync(this.#user).finally(() => {
			this.#running = null;
			if (this.#rerun) {
				this.#rerun = false;
				void this.syncNow();
			}
		});
		return this.#running;
	}

	async #sync(user: SyncUser) {
		clearTimeout(this.#timeout);
		this.status = 'syncing';
		let status: SyncStatus;
		try {
			await this.#ensureServerSession(user);
			let pushed = await pushChanges(user.id);
			try {
				await pushSettings(user.id);
			} catch (error) {
				if (error instanceof OfflineError || isUnauthorized(error)) throw error;
				// They stay dirty, and are sent on the next sync.
				console.error('Failed to sync the settings', error);
				pushed = false;
			}
			await pullChanges(user.id);
			if (this.#user?.id === user.id) {
				// Versions expire, also of notes that aren't changed anymore. Once a session is enough.
				if (!this.lastPulledAt) {
					thinOutAll().catch((error) => console.error('Failed to thin out the history', error));
				}
				this.lastPulledAt = new Date();
			}
			status = pushed ? 'idle' : 'error';
		} catch (error) {
			if (error instanceof OfflineError) {
				status = 'offline';
			} else if (error instanceof OutdatedKeysError) {
				status = 'outdated-keys';
			} else if (isUnauthorized(error)) {
				status = 'signed-out';
			} else {
				console.error('Sync failed', error);
				status = 'error';
			}
		}
		// Ignore the result if the user signed out in the meantime.
		if (this.#user?.id === user.id) {
			this.status = status;
			if (status === 'idle') this.#keepKeysUp(user);
		}
	}

	/**
	 * Does what's left to keep the user's notes safe from quantum computers, in the background,
	 * now and then (see `../keys/KeyUpkeep.ts`). Syncs again when that changed something.
	 */
	#keepKeysUp(user: SyncUser) {
		if (this.#upkeep) return;
		if (!this.#upkeepMore && Date.now() - this.#upkeepAt < KEY_UPKEEP_INTERVAL_MS) return;
		const session = getUnlockedSession();
		if (session?.userId !== user.id) return;
		this.#upkeep = runKeyUpkeep(user.id, session.privateKey)
			.then(({ changed, more }) => {
				// Only right away again if this time got somewhere, so a note that keeps failing doesn't
				// keep it going.
				this.#upkeepMore = more && changed;
				if (changed && this.#user?.id === user.id) this.requestSync();
			})
			.catch((error) => {
				this.#upkeepMore = false;
				if (!(error instanceof OfflineError)) console.error('Key upkeep failed', error);
			})
			.finally(() => {
				this.#upkeepAt = Date.now();
				this.#upkeep = null;
			});
	}

	/**
	 * Makes sure the server session belongs to this user. The session may have
	 * expired, or belong to another account, e.g. after signing out while
	 * offline. In that case, sign in again with the auth key from the unlocked
	 * session.
	 */
	async #ensureServerSession(user: SyncUser) {
		let serverUser = await fetchServerUser();
		if (serverUser?.id !== user.id) {
			const session = getUnlockedSession();
			if (this.#signInRejected || session?.userId !== user.id) {
				throw new ApiError('Not signed in', 401);
			}
			try {
				await signInUsername(user.username, session.authKey);
			} catch (error) {
				if (isUnauthorized(error)) this.#signInRejected = true;
				throw error;
			}
			serverUser = await fetchServerUser();
			if (serverUser?.id !== user.id) throw new ApiError('Not signed in', 401);
		}
		await checkKeys(serverUser);
	}
}

/** The user the server session belongs to, or null if there's none. */
async function fetchServerUser() {
	const response = await fetchOrOffline('/api/user');
	if (response.ok) return (await response.json()) as { id: string; publicKey: string };
	if (response.status === 401) return null;
	throw await toApiError(response);
}

/**
 * Thrown when the account's keys were replaced on another device (see `upgradeAccountKeys` in
 * `../auth/Account.ts`) while this one still has the earlier private key: it can't open what's
 * sealed with the new one, so it should log in again to get it, before syncing on.
 */
export class OutdatedKeysError extends Error {
	constructor() {
		super('The account’s keys were replaced on another device');
	}
}

/** Checks that the unlocked private key is the account's current one. */
async function checkKeys(serverUser: { publicKey: string }) {
	const privateKey = getUnlockedSession()?.privateKey;
	if (!privateKey) return;
	let publicKey: Uint8Array;
	try {
		publicKey = await publicKeyOf(privateKey);
	} catch (error) {
		console.error('The unlocked private key is unusable', error);
		throw new OutdatedKeysError();
	}
	if (publicKey.toBase64() !== serverUser.publicKey) throw new OutdatedKeysError();
}

export const syncEngine = new SyncEngine();
