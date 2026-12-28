import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadKeys, type Keys } from '#lib/keys.js';
import { clearUnlockedSession, storeUnlockedSession } from '../auth/Session';
import { db, type Note, type NoteData } from '../Database';
import { updateNoteData } from '../note/NotesCRUD';
import { decryptNoteUserData } from '../serialization/Serialize';
import { HIDDEN_TAG } from '../tags/Tags';
import { CONFLICT_COPY_TAG } from './Conflicts';
import { syncEngine } from './Sync.svelte';

// How the app sends changes and merges what the server refuses, against a server faked in `fetch`
// that has one note, and refuses changes like the real one.

// Only SvelteKit provides this, and the database is named after it.
vi.mock('$app/env/public', () => ({ PUBLIC_APP_NAME: 'plakkert-test' }));

let keys: Keys;
beforeAll(async () => {
	keys = await loadKeys();
});
afterEach(async () => {
	syncEngine.stop();
	await syncEngine.finished();
	clearUnlockedSession();
	vi.unstubAllGlobals();
});

const b64 = (bytes: Uint8Array) => bytes.toBase64();
const json = (body: unknown) => new Response(JSON.stringify(body));
const data = (text: string): NoteData => ({ content: `<p>${text}</p>`, meta: { color: 'red' } });

async function setUp() {
	const user = { id: crypto.randomUUID(), username: 'someone' };
	const { publicKey, privateKey } = keys.generateKeyPair();
	storeUnlockedSession({ userId: user.id, privateKey, authKey: 'auth key' });
	const ring = keys.generateNoteKey();
	const encrypt = (value: unknown) => keys.encryptWithNoteKey(JSON.stringify(value), ring);
	const read = (bytes: Uint8Array) =>
		JSON.parse(
			new TextDecoder().decode(keys.decryptWithNoteKey(bytes, ring).plaintext)
		) as NoteData;

	const start = Date.now() - 60_000;
	const note: Note<Uint8Array> = {
		id: crypto.randomUUID(),
		ownerId: user.id,
		data: encrypt(data('base')),
		createdAt: new Date(start),
		updatedAt: new Date(start),
		dirty: 0
	};
	const encryptedKey = keys.seal(ring, publicKey);
	await db.notes.put(note);
	await db.noteKeys.put({
		id: crypto.randomUUID(),
		noteId: note.id,
		userId: user.id,
		encryptedKey,
		permission: 'edit',
		tags: encrypt({ mine: 1, [HIDDEN_TAG]: 1 })
	});

	const server = {
		content: b64(note.data),
		updatedAt: start,
		/** Notes created on the server, by id. */
		created: [] as string[],
		/** Runs once a batch was stored, before the response is there. */
		onStored: async () => {},
		set(text: string, updatedAt: number) {
			server.content = b64(encrypt(data(text)));
			server.updatedAt = updatedAt;
		},
		text: () => read(Uint8Array.fromBase64(server.content)).content
	};
	interface Item {
		id: string;
		note?: { content: string; updatedAt: number; baseUpdatedAt?: number | null };
		tags?: unknown;
	}
	const write = ({ id, note: change }: Item) => {
		if (!change) return undefined;
		if (id !== note.id) server.created.push(id);
		else if (change.baseUpdatedAt !== server.updatedAt) {
			const body = {
				id,
				owner: user.id,
				ownerUsername: 'someone',
				content: server.content,
				noteKey: b64(encryptedKey),
				permissions: 'edit',
				tags: null,
				tagsUpdatedAt: null,
				createdAt: note.createdAt,
				updatedAt: new Date(server.updatedAt),
				deletedAt: null
			};
			return { status: 409, body };
		} else Object.assign(server, { content: change.content, updatedAt: change.updatedAt });
		return { status: 200, body: {} };
	};
	vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
		const { pathname } = new URL(input, location.origin);
		if (pathname === '/api/user') return json({ id: user.id, publicKey: b64(publicKey) });
		if (pathname === '/api/notes/changes') {
			return json({ notes: [], ids: [], cursor: 1, history: null });
		}
		if (pathname === '/api/user/keys/upkeep') {
			return json({ reseal: [], rotate: [], versions: [], waiting: 0 });
		}
		const { notes } = JSON.parse(init.body as string) as { notes: Item[] };
		const results = notes.map((item) => ({
			id: item.id,
			note: write(item),
			tags: item.tags && { status: 200, body: {} }
		}));
		await server.onStored();
		return json({ results });
	});

	let shown = { updatedAt: start as number | null, data: data('base') };
	return {
		user,
		note,
		server,
		read,
		ring,
		/** Changes the note here, as typing in it does. */
		async edit(text: string) {
			const saved = await updateNoteData(note.id, data(text), ring, {
				from: shown,
				userId: user.id
			});
			shown = saved!;
			return saved!;
		},
		async sync() {
			syncEngine.start(user);
			await syncEngine.syncNow();
			await syncEngine.finished();
		},
		local: async () => (await db.notes.get(note.id))!,
		copies: async () =>
			(await db.notes.where({ ownerId: user.id }).toArray()).filter(({ id }) => id !== note.id)
	};
}

describe('syncing changes to a note that changed elsewhere', () => {
	it('merges them, sends that right away, and makes no copy', async () => {
		const { server, edit, sync, local, copies, read } = await setUp();
		await edit('base mine');
		// Also when the other device's clock is ahead.
		server.set('their base', Date.now() + 50_000);
		await sync();
		expect(server.text()).toBe('<p>their base mine</p>');
		const stored = await local();
		expect(read(stored.data).content).toBe('<p>their base mine</p>');
		expect(stored.updatedAt.getTime()).toBe(server.updatedAt);
		expect(stored).toMatchObject({ dirty: 0 });
		expect(stored.base).toBeUndefined();
		expect(await copies()).toEqual([]);
	});

	it('keeps what clashes in a copy, with the user’s tags, and sends it too', async () => {
		const { user, server, edit, sync, copies } = await setUp();
		await edit('mine');
		server.set('theirs', Date.now() - 1000);
		// Neither is like what it was, so both lines are kept: no clash.
		await sync();
		expect(server.text()).toBe('<p>theirs</p><p>mine</p>');
		expect(await copies()).toEqual([]);

		await db.notes.where({ ownerId: user.id }).delete();
		const again = await setUp();
		await again.edit('one base mine');
		await again.sync();
		again.server.set('one base theirs', again.server.updatedAt + 1);
		await again.edit('one base my own');
		await again.sync();
		expect(again.server.text()).toBe('<p>one base my own</p>');
		const [copy, ...more] = await again.copies();
		expect(more).toEqual([]);
		expect(again.server.created).toEqual([copy.id]);
		const key = (await db.noteKeys.where({ noteId: copy.id }).first())!;
		const session = JSON.parse(sessionStorage.getItem('plakkert_session')!) as {
			privateKey: string;
		};
		const copyRing = keys.open(key.encryptedKey, Uint8Array.fromBase64(session.privateKey)).message;
		const { tags } = await decryptNoteUserData(key.tags!, copyRing);
		expect(Object.keys(tags).sort()).toEqual([HIDDEN_TAG, CONFLICT_COPY_TAG, 'mine'].sort());
		const text = new TextDecoder().decode(keys.decryptWithNoteKey(copy.data, copyRing).plaintext);
		expect(JSON.parse(text)).toEqual(data('one base theirs'));
	});

	it('doesn’t take its own change for another one when the response was lost', async () => {
		const { server, edit, sync, copies } = await setUp();
		await edit('base word');
		server.onStored = async () => {
			throw new TypeError('Failed to fetch');
		};
		await sync();
		expect(syncEngine.status).toBe('offline');
		expect(server.text()).toBe('<p>base word</p>');
		// Would clash with "word", had that come from elsewhere.
		await edit('base wording');
		server.onStored = async () => {};
		await sync();
		expect(server.text()).toBe('<p>base wording</p>');
		expect(await copies()).toEqual([]);
	});

	it('goes on from what was sent when the note is changed meanwhile', async () => {
		const { server, edit, sync, local, copies } = await setUp();
		await edit('base word');
		server.onStored = async () => {
			server.onStored = async () => {};
			await edit('base wording');
		};
		await sync();
		await sync();
		expect(server.text()).toBe('<p>base wording</p>');
		expect((await local()).dirty).toBe(0);
		expect(await copies()).toEqual([]);
	});

	it('merges what was typed in a version that isn’t the stored one anymore', async () => {
		const { note, edit, sync, server, ring } = await setUp();
		await db.notes.update(note.id, {
			data: keys.encryptWithNoteKey(JSON.stringify(data('their base')), ring),
			updatedAt: new Date(note.updatedAt.getTime() + 5)
		});
		server.set('their base', note.updatedAt.getTime() + 5);
		expect((await edit('base mine')).data.content).toBe('<p>their base mine</p>');
		await sync();
		expect(server.text()).toBe('<p>their base mine</p>');
	});
});
