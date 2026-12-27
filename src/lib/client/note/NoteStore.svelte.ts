import { liveQuery } from 'dexie';
import { db, type Note, type NotePermission } from '../Database';
import { decryptNoteData, decryptNoteKey, decryptNoteUserData } from '../serialization/Serialize';
import { buildSearchText, htmlToText, normalizeForSearch } from '../search/Search';
import {
	decryptSyncedSettings,
	defaultSyncedSettings,
	type SyncedSettings
} from '../settings/SyncedSettings';
import {
	isTrashed,
	tagOrderComparator,
	userTags,
	type NoteTags,
	type NoteUserData
} from '../tags/Tags';
import type { RuntimeUser } from '#lib/types.js';

/** A decrypted note, as shown in the app. */
export interface NoteEntry {
	note: Note;
	/** The decrypted key of the note. */
	noteKey: Uint8Array;
	permission: NotePermission;
	/** The user's own tags for the note, including whether it is archived or trashed. */
	tags: NoteTags;
	/** Shown in place of the note's text while it's hidden, or '' for none. The user's own too. */
	hiddenMessage: string;
	/** The note's text and tags, normalized for searching. */
	searchText: string;
}

export interface TagSummary {
	name: string;
	/** Number of notes with the tag, not counting notes in the trash. */
	count: number;
}

interface EncryptedRow {
	note: Note<Uint8Array>;
	encryptedKey: Uint8Array;
	encryptedTags: Uint8Array | undefined;
	permission: NotePermission;
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
	a === b || (!!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]));

/**
 * The user's notes, decrypted. Updates whenever IndexedDB changes, e.g. after
 * every save and sync. All views (notes, tags, archive, trash and search)
 * filter this one list, so every note is only decrypted once.
 */
export class NoteStore {
	entries = $state.raw<NoteEntry[] | null>(null);
	failedCount = $state(0);
	loadError = $state<Error | null>(null);
	/** What is being searched for. Kept here, so it stays when switching between views. */
	searchQuery = $state('');
	/**
	 * Whether notes are being selected in the view. On narrow screens, the navigation makes way
	 * for the selection meanwhile, as going elsewhere would end it anyway.
	 */
	selecting = $state(false);

	/** The user's settings that sync across devices. */
	settings = $state.raw<SyncedSettings>(defaultSyncedSettings);
	/** Compares tag names, to sort them in the user's own order. */
	compareTags = $derived(tagOrderComparator(this.settings.tagOrder));
	/**
	 * Since when the user keeps the history of their notes, as last heard from the server, or null
	 * when they don't. See `history/LocalHistory.ts`.
	 */
	historySince = $state<number | null>(null);

	/** The tags the user has, in their own order. */
	tags: TagSummary[] = $derived.by(() => {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local to this computation
		const counts = new Map<string, number>();
		for (const { tags } of this.entries ?? []) {
			const trashed = isTrashed(tags);
			for (const tag of userTags(tags)) {
				counts.set(tag, (counts.get(tag) ?? 0) + (trashed ? 0 : 1));
			}
		}
		return [...counts]
			.map(([name, count]) => ({ name, count }))
			.sort((a, b) => this.compareTags(a.name, b.name));
	});

	#user: RuntimeUser;
	// Plain caches that are never rendered, so they don't need to be reactive. They make sure only
	// notes and tags that actually changed are decrypted again.
	/** Opened note key rings, by note, with the sealed ring they were opened from. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	#noteKeys = new Map<string, { encryptedKey: Uint8Array; noteKey: Uint8Array }>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	#notes = new Map<string, { updatedAt: number; note: Note; normalizedText: string }>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	#tags = new Map<string, { encrypted: Uint8Array | undefined; data: NoteUserData }>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	#entries = new Map<string, NoteEntry>();

	constructor(user: RuntimeUser) {
		this.#user = user;
	}

	/** Starts following the database. Returns a function that stops it. */
	start() {
		let latestResult = 0;
		const userId = this.#user.id;
		const subscription = liveQuery(async () => {
			const noteKeys = await db.noteKeys.where({ userId }).toArray();
			const notes = await db.notes.bulkGet(noteKeys.map((noteKey) => noteKey.noteId));
			return noteKeys.flatMap((noteKey, i): EncryptedRow[] => {
				const note = notes[i];
				return note && !note.deletedAt
					? [
							{
								note,
								encryptedKey: noteKey.encryptedKey,
								encryptedTags: noteKey.tags,
								permission: noteKey.permission ?? 'edit'
							}
						]
					: [];
			});
		}).subscribe({
			next: async (rows) => {
				const result = ++latestResult;
				const decrypted = await Promise.all(rows.map((row) => this.#decrypt(row)));
				// A newer result may have arrived while decrypting.
				if (result !== latestResult) return;

				this.failedCount = decrypted.filter((entry) => entry === null).length;
				this.entries = decrypted.filter((entry) => entry !== null);
				this.loadError = null;
			},
			error: (error) => {
				console.error(error);
				this.loadError = error;
			}
		});
		const settings = this.#followSettings();
		const history = liveQuery(() => db.syncState.get(userId)).subscribe({
			next: (state) => (this.historySince = state?.historySince ?? null),
			error: (error) => console.error(error)
		});
		return () => {
			subscription.unsubscribe();
			settings.unsubscribe();
			history.unsubscribe();
		};
	}

	/** Whether the user keeps the history of a note: theirs, or one of someone who keeps it too. */
	keepsHistory(note: Note) {
		if (this.historySince === null) return false;
		return note.ownerId === this.#user.id || note.historySince != null;
	}

	#followSettings() {
		let latestResult = 0;
		const user = this.#user;
		return liveQuery(() => db.syncedSettings.get(user.id)).subscribe({
			next: async (row) => {
				const result = ++latestResult;
				try {
					const settings = await decryptSyncedSettings(row?.content, user);
					if (result === latestResult) this.settings = settings;
				} catch (error) {
					// The defaults are used instead, until they're saved again.
					console.error('Failed to decrypt the settings', error);
				}
			},
			error: (error) => console.error(error)
		});
	}

	async #decrypt(row: EncryptedRow): Promise<NoteEntry | null> {
		const { id } = row.note;
		let noteKey: Uint8Array;
		let note: Note;
		let normalizedText: string;
		try {
			// Sealed again, e.g. after the key was rotated: then it's opened again too.
			const cachedKey = this.#noteKeys.get(id);
			noteKey =
				cachedKey && sameBytes(cachedKey.encryptedKey, row.encryptedKey)
					? cachedKey.noteKey
					: await decryptNoteKey(row.encryptedKey, this.#user.decodedPrivateKey);
			this.#noteKeys.set(id, { encryptedKey: row.encryptedKey, noteKey });

			const updatedAt = row.note.updatedAt.getTime();
			const cached = this.#notes.get(id);
			// Whether its owner keeps history can change without the note changing.
			if (cached?.updatedAt === updatedAt && cached.note.historySince === row.note.historySince) {
				({ note, normalizedText } = cached);
			} else {
				note = { ...row.note, data: await decryptNoteData(row.note.data, noteKey) };
				normalizedText = normalizeForSearch(htmlToText(note.data.content));
				this.#notes.set(id, { updatedAt, note, normalizedText });
			}
		} catch (error) {
			console.error(`Failed to decrypt note ${id}`, error);
			return null;
		}

		// A note whose tags can't be decrypted is still shown, just without its tags.
		let data: NoteUserData = { tags: {}, hiddenMessage: '' };
		const cachedTags = this.#tags.get(id);
		if (cachedTags && sameBytes(cachedTags.encrypted, row.encryptedTags)) {
			data = cachedTags.data;
		} else {
			try {
				if (row.encryptedTags) data = await decryptNoteUserData(row.encryptedTags, noteKey);
			} catch (error) {
				console.error(`Failed to decrypt the tags of note ${id}`, error);
			}
			this.#tags.set(id, { encrypted: row.encryptedTags, data });
		}
		const { tags, hiddenMessage } = data;

		// The same entry as before if nothing changed, so only notes that did change are updated in
		// the page. Otherwise, every save would update every note that is shown.
		const previous = this.#entries.get(id);
		if (
			previous?.note === note &&
			previous.tags === tags &&
			previous.hiddenMessage === hiddenMessage &&
			previous.noteKey === noteKey &&
			previous.permission === row.permission
		) {
			return previous;
		}
		const entry: NoteEntry = {
			note,
			noteKey,
			permission: row.permission,
			tags,
			hiddenMessage,
			// A hidden note can also be found by the message shown in its place.
			searchText: buildSearchText(
				[normalizedText, normalizeForSearch(hiddenMessage)].join('\n'),
				userTags(tags)
			)
		};
		this.#entries.set(id, entry);
		return entry;
	}
}
