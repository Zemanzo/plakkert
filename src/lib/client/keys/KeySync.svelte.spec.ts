import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadKeys, loadSodium, rotateNoteKeyRing, type Keys } from '#lib/keys.js';
import { db, type Note, type NoteKey } from '../Database';
import { clearUnlockedSession, storeUnlockedSession } from '../auth/Session';
import { syncEngine } from '../sync/Sync.svelte';
import { RESEAL_BATCH, runKeyUpkeep } from './KeyUpkeep';

// The app's side of X-Wing keys, rotated note keys and the upkeep, against a server faked in
// `fetch`: what the sync engine takes from the server and sends, and what the upkeep sends.

// Only SvelteKit provides this, and the database is named after it.
vi.mock('$app/env/public', () => ({ PUBLIC_APP_NAME: 'plakkert-test' }));

let keys: Keys;
beforeAll(async () => {
	keys = await loadKeys();
});

afterEach(() => {
	syncEngine.stop();
	clearUnlockedSession();
	vi.unstubAllGlobals();
});

const b64 = (bytes: Uint8Array) => bytes.toBase64();
const json = (body: unknown, status = 200) =>
	new Response(body === null ? null : JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});
const NOTHING_TO_DO = { reseal: [], rotate: [], versions: [], waiting: 0 };

type Route = (body: unknown, url: URL) => Response | Promise<Response>;

/** Fakes the server: `routes` by method and path, and every request that was made. */
function fakeServer(routes: Record<string, Route>) {
	const requests: { route: string; body: unknown }[] = [];
	vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
		const url = new URL(input, location.origin);
		const route = `${init.method ?? 'GET'} ${url.pathname}`;
		const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
		requests.push({ route, body });
		const handler = routes[route];
		if (!handler) return json({ message: `Not faked: ${route}` }, 500);
		return handler(body, url);
	});
	return {
		requests,
		bodiesOf: (route: string) => requests.filter((r) => r.route === route).map((r) => r.body)
	};
}

/** A user with an X-Wing key pair, unlocked in this tab. */
async function unlockedUser(kind: 'xwing' | 'upgraded' = 'xwing') {
	const id = crypto.randomUUID();
	const pair: {
		publicKey: Uint8Array;
		privateKey: Uint8Array;
		legacyPublicKey: Uint8Array | null;
	} =
		kind === 'xwing'
			? { ...keys.generateKeyPair(), legacyPublicKey: null }
			: keys.upgradeKeyPair((await loadSodium()).crypto_box_keypair().privateKey);
	storeUnlockedSession({ userId: id, privateKey: pair.privateKey, authKey: 'auth key' });
	return { id, username: `user-${id}`, ...pair };
}

const encrypt = (value: unknown, ring: Uint8Array) =>
	keys.encryptWithNoteKey(JSON.stringify(value), ring);
const decrypt = (encrypted: Uint8Array, ring: Uint8Array) => {
	const { plaintext, keyIndex } = keys.decryptWithNoteKey(encrypted, ring);
	return { value: JSON.parse(new TextDecoder().decode(plaintext)) as unknown, keyIndex };
};

/** A note of the user's on this device, as the server had it, and its key. */
async function localNote(
	user: { id: string; publicKey: Uint8Array },
	ring: Uint8Array,
	{
		keyGeneration = 0,
		dirty = 0 as 0 | 1,
		data = encrypt({ content: 'Here' }, ring),
		tags
	}: { keyGeneration?: number; dirty?: 0 | 1; data?: Uint8Array; tags?: Uint8Array } = {}
) {
	const updatedAt = new Date(Date.now() - 60_000);
	const note: Note<Uint8Array> = {
		id: crypto.randomUUID(),
		ownerId: user.id,
		data,
		createdAt: updatedAt,
		updatedAt,
		dirty
	};
	const noteKey: NoteKey = {
		id: crypto.randomUUID(),
		noteId: note.id,
		userId: user.id,
		encryptedKey: keys.seal(ring, user.publicKey),
		permission: 'edit',
		keyGeneration,
		...(tags && { tags, tagsUpdatedAt: updatedAt, tagsDirty: 0 as const })
	};
	await db.notes.put(note);
	await db.noteKeys.put(noteKey);
	return { note, noteKey };
}

/** The note as `/api/notes/changes` lists it. */
const serverNote = (
	user: { id: string },
	note: Note<Uint8Array>,
	{
		content,
		noteKey,
		keyGeneration,
		tags = null,
		updatedAt = note.updatedAt
	}: {
		content: Uint8Array;
		noteKey: Uint8Array;
		keyGeneration: number;
		tags?: Uint8Array | null;
		updatedAt?: Date;
	}
) => ({
	id: note.id,
	owner: user.id,
	ownerUsername: 'owner',
	content: b64(content),
	noteKey: b64(noteKey),
	permissions: 'edit',
	tags: tags && b64(tags),
	tagsUpdatedAt: tags ? updatedAt.toISOString() : null,
	createdAt: note.createdAt.toISOString(),
	updatedAt: updatedAt.toISOString(),
	deletedAt: null,
	keyGeneration
});

/** The routes every sync needs, with the user's public key as the server has it. */
const syncRoutes = (user: { id: string; publicKey: Uint8Array }, changes: unknown[] = []) => ({
	'GET /api/user': () => json({ id: user.id, publicKey: b64(user.publicKey) }),
	'GET /api/notes/changes': () => json({ notes: changes, ids: [], cursor: 1, history: null }),
	'GET /api/user/keys/upkeep': () => json(NOTHING_TO_DO)
});

async function syncOnce(user: { id: string; username: string }) {
	syncEngine.start({ id: user.id, username: user.username });
	await syncEngine.finished();
	await expect.poll(() => syncEngine.status).not.toBe('syncing');
	await syncEngine.finished();
}

const ownKey = (noteId: string, userId: string) => db.noteKeys.where({ noteId, userId }).first();

describe('syncing rotated note keys', () => {
	it('takes the rotated key ring, and the content the owner encrypted with it', async () => {
		const user = await unlockedUser();
		const ring = keys.generateNoteKey();
		const { note } = await localNote(user, ring);
		const rotated = rotateNoteKeyRing(ring, keys.generateNoteKey());
		const sealed = keys.seal(rotated, user.publicKey);
		const content = encrypt({ content: 'Here' }, rotated);
		fakeServer(
			syncRoutes(user, [serverNote(user, note, { content, noteKey: sealed, keyGeneration: 1 })])
		);

		await syncOnce(user);

		const stored = await ownKey(note.id, user.id);
		expect(stored?.keyGeneration).toBe(1);
		expect(b64(stored!.encryptedKey)).toBe(b64(sealed));
		const local = await db.notes.get(note.id);
		expect(b64(local!.data)).toBe(b64(content));
		expect(decrypt(local!.data, rotated).keyIndex).toBe(0);
	});

	it('keeps a newer local change over the rotated content, but takes the key', async () => {
		const user = await unlockedUser();
		const ring = keys.generateNoteKey();
		const edited = encrypt({ content: 'Edited here' }, ring);
		const { note } = await localNote(user, ring, { data: edited, dirty: 1 });
		const rotated = rotateNoteKeyRing(ring, keys.generateNoteKey());
		const older = new Date(note.updatedAt.getTime() - 1000);
		const server = fakeServer({
			...syncRoutes(user, [
				serverNote(user, note, {
					content: encrypt({ content: 'Before' }, rotated),
					noteKey: keys.seal(rotated, user.publicKey),
					keyGeneration: 1,
					updatedAt: older
				})
			]),
			// The change was sent with the old key first: the server says so, with the note.
			'POST /api/notes/batch': (body) => {
				const [item] = (body as { notes: { id: string; note: { keyGeneration: number } }[] }).notes;
				if (item.note.keyGeneration === 1) {
					return json({ results: [{ id: item.id, note: { status: 200, body: {} } }] });
				}
				const current = serverNote(user, note, {
					content: encrypt({ content: 'Before' }, rotated),
					noteKey: keys.seal(rotated, user.publicKey),
					keyGeneration: 1,
					updatedAt: older
				});
				return json({ results: [{ id: item.id, note: { status: 409, body: current } }] });
			}
		});

		await syncOnce(user);
		expect((await ownKey(note.id, user.id))?.keyGeneration).toBe(1);
		const local = await db.notes.get(note.id);
		expect(decrypt(local!.data, rotated).value).toEqual({ content: 'Edited here' });

		// The next sync sends it again, encrypted with the new key.
		await syncEngine.syncNow();
		const sent = server.bodiesOf('POST /api/notes/batch') as {
			notes: { note: { content: string; keyGeneration: number } }[];
		}[];
		expect(sent.map((body) => body.notes[0].note.keyGeneration)).toEqual([0, 1]);
		const resent = Uint8Array.fromBase64(sent[1].notes[0].note.content);
		expect(decrypt(resent, rotated)).toEqual({ value: { content: 'Edited here' }, keyIndex: 0 });
		expect((await db.notes.get(note.id))?.dirty).toBe(0);
	});

	it('sends changes, tags and history with the current key and its generation', async () => {
		const user = await unlockedUser();
		const old = keys.generateNoteKey();
		const ring = rotateNoteKeyRing(old, keys.generateNoteKey());
		// Encrypted on this device before the rotation reached it.
		const { note } = await localNote(user, ring, {
			keyGeneration: 1,
			dirty: 1,
			data: encrypt({ content: 'Old key' }, old),
			tags: encrypt({ tags: { a: 1 } }, old)
		});
		await db.noteKeys.where({ noteId: note.id }).modify({ tagsDirty: 1 });
		await db.syncState.put({ userId: user.id, cursor: 0, historySince: 5 });
		await db.noteVersions.put({
			userId: user.id,
			noteId: note.id,
			updatedAt: new Date(note.updatedAt.getTime() - 1000),
			data: encrypt({ content: 'Earlier' }, old),
			since: 5,
			unsent: 1
		});
		const server = fakeServer({
			...syncRoutes(user),
			'POST /api/notes/batch': (body) => {
				const [item] = (body as { notes: { id: string }[] }).notes;
				return json({
					results: [
						{
							id: item.id,
							note: { status: 200, body: {} },
							tags: { status: 200, body: {} },
							versions: [{ status: 200 }]
						}
					]
				});
			}
		});

		await syncOnce(user);

		const [sent] = server.bodiesOf('POST /api/notes/batch') as {
			notes: {
				note: { content: string; keyGeneration: number };
				tags: { tags: string; keyGeneration: number };
				versions: { content: string; keyGeneration: number }[];
			}[];
		}[];
		const item = sent.notes[0];
		expect(item.note.keyGeneration).toBe(1);
		expect(decrypt(Uint8Array.fromBase64(item.note.content), ring).keyIndex).toBe(0);
		expect(item.tags.keyGeneration).toBe(1);
		expect(decrypt(Uint8Array.fromBase64(item.tags.tags), ring)).toEqual({
			value: { tags: { a: 1 } },
			keyIndex: 0
		});
		expect(item.versions[0].keyGeneration).toBe(1);
		expect(decrypt(Uint8Array.fromBase64(item.versions[0].content), ring).keyIndex).toBe(0);
	});

	it('sends a note that was never rotated as it is', async () => {
		const user = await unlockedUser();
		const ring = keys.generateNoteKey();
		const data = encrypt({ content: 'New' }, ring);
		const { note } = await localNote(user, ring, { dirty: 1, data });
		const server = fakeServer({
			...syncRoutes(user),
			'POST /api/notes/batch': () =>
				json({ results: [{ id: note.id, note: { status: 200, body: {} } }] })
		});
		await syncOnce(user);
		const [sent] = server.bodiesOf('POST /api/notes/batch') as {
			notes: { note: { content: string; keyGeneration: number } }[];
		}[];
		expect(sent.notes[0].note).toMatchObject({ content: b64(data), keyGeneration: 0 });
	});
});

describe('keys replaced on another device', () => {
	it('stops syncing until the user logs in again', async () => {
		const user = await unlockedUser();
		await localNote(user, keys.generateNoteKey(), { dirty: 1 });
		const replaced = keys.generateKeyPair().publicKey;
		const server = fakeServer({
			...syncRoutes(user),
			'GET /api/user': () => json({ id: user.id, publicKey: b64(replaced) })
		});
		await syncOnce(user);
		expect(syncEngine.status).toBe('outdated-keys');
		expect(server.bodiesOf('POST /api/notes/batch')).toEqual([]);
		expect(server.bodiesOf('GET /api/notes/changes')).toEqual([]);
	});

	it('syncs with an upgraded key pair, whose public key is the X-Wing one', async () => {
		const user = await unlockedUser('upgraded');
		fakeServer(syncRoutes(user));
		await syncOnce(user);
		expect(syncEngine.status).toBe('idle');
	});
});

describe('runKeyUpkeep', () => {
	it('seals note keys again, and the user’s tags and settings', async () => {
		const user = await unlockedUser('upgraded');
		const ring = keys.generateNoteKey();
		const x25519Box = b64(keys.seal(ring, user.legacyPublicKey!));
		// Someone else's note, whose key was rotated: the user's tags still have the old key.
		const old = keys.generateNoteKey();
		const rotated = rotateNoteKeyRing(old, keys.generateNoteKey());
		const { note } = await localNote(user, rotated, {
			keyGeneration: 1,
			tags: encrypt({ tags: { mine: 1 } }, old)
		});
		const settingsAt = new Date(Date.now() - 1000);
		await db.syncedSettings.put({
			userId: user.id,
			content: keys.seal(new TextEncoder().encode('{"tagOrder":["mine"]}'), user.legacyPublicKey!),
			updatedAt: settingsAt,
			dirty: 0
		});
		const server = fakeServer({
			'GET /api/user/keys/upkeep': () =>
				json({ ...NOTHING_TO_DO, reseal: [{ noteId: 'n1', noteKey: x25519Box }] }),
			'POST /api/user/keys/reseal': () => json({ resealed: 1 })
		});

		expect(await runKeyUpkeep(user.id, user.privateKey)).toEqual({ changed: true, more: false });

		const [{ noteKeys: reseals }] = server.bodiesOf('POST /api/user/keys/reseal') as {
			noteKeys: { noteId: string; from: string; noteKey: string }[];
		}[];
		expect(reseals).toHaveLength(1);
		expect(reseals[0]).toMatchObject({ noteId: 'n1', from: x25519Box });
		const opened = keys.open(Uint8Array.fromBase64(reseals[0].noteKey), user.privateKey);
		expect(opened.kind).toBe('xwing');
		expect(b64(opened.message)).toBe(b64(ring));

		const tagged = await ownKey(note.id, user.id);
		expect(tagged?.tagsDirty).toBe(1);
		expect(decrypt(tagged!.tags!, rotated)).toEqual({ value: { tags: { mine: 1 } }, keyIndex: 0 });

		const settings = await db.syncedSettings.get(user.id);
		expect(settings?.dirty).toBe(1);
		expect(settings!.updatedAt.getTime()).toBeGreaterThan(settingsAt.getTime());
		expect(keys.open(settings!.content, user.privateKey).kind).toBe('xwing');

		// Once done, there's nothing left to do.
		fakeServer({ 'GET /api/user/keys/upkeep': () => json(NOTHING_TO_DO) });
		expect(await runKeyUpkeep(user.id, user.privateKey)).toEqual({ changed: false, more: false });
	});

	it('rotates a note’s key, and encrypts its history again', async () => {
		const user = await unlockedUser();
		const ring = keys.generateNoteKey();
		const noteId = crypto.randomUUID();
		const updatedAt = new Date(Date.now() - 60_000).toISOString();
		let stored = {
			content: b64(encrypt({ content: 'Secret' }, ring)),
			noteKey: b64(keys.seal(ring, user.publicKey)),
			tags: b64(encrypt({ tags: { t: 1 } }, ring)),
			tagsUpdatedAt: updatedAt,
			updatedAt,
			deletedAt: null,
			keyGeneration: 0
		};
		let versions = [1, 2].map((at) => ({
			updatedAt: at,
			content: b64(encrypt({ content: `Version ${at}` }, ring)),
			keyGeneration: 0
		}));
		const server = fakeServer({
			'GET /api/user/keys/upkeep': () =>
				json({
					...NOTHING_TO_DO,
					rotate: [
						{
							noteId,
							keyGeneration: 0,
							members: [{ userId: user.id, publicKey: b64(user.publicKey) }]
						}
					]
				}),
			[`GET /api/notes/${noteId}`]: () => json(stored),
			[`POST /api/notes/${noteId}/key`]: (body) => {
				const rotation = body as {
					keyGeneration: number;
					content: string;
					tags: string;
					noteKeys: { noteKey: string }[];
				};
				stored = {
					...stored,
					content: rotation.content,
					tags: rotation.tags,
					noteKey: rotation.noteKeys[0].noteKey,
					keyGeneration: rotation.keyGeneration + 1
				};
				return json({ keyGeneration: stored.keyGeneration });
			},
			[`GET /api/notes/${noteId}/versions`]: () => json({ since: 1, versions }),
			[`PUT /api/notes/${noteId}/versions`]: (body) => {
				const batch = body as { keyGeneration: number; versions: typeof versions };
				versions = batch.versions.map((version) => ({
					...version,
					keyGeneration: batch.keyGeneration
				}));
				return json({ updated: batch.versions.length });
			}
		});

		expect(await runKeyUpkeep(user.id, user.privateKey)).toEqual({ changed: true, more: false });

		const [rotation] = server.bodiesOf(`POST /api/notes/${noteId}/key`) as {
			keyGeneration: number;
			updatedAt: number;
			tagsUpdatedAt: number;
		}[];
		expect(rotation).toMatchObject({
			keyGeneration: 0,
			updatedAt: Date.parse(updatedAt),
			tagsUpdatedAt: Date.parse(updatedAt)
		});
		const newRing = keys.open(Uint8Array.fromBase64(stored.noteKey), user.privateKey).message;
		expect(newRing.length).toBe(64);
		expect(decrypt(Uint8Array.fromBase64(stored.content), newRing)).toEqual({
			value: { content: 'Secret' },
			keyIndex: 0
		});
		expect(decrypt(Uint8Array.fromBase64(stored.tags), newRing).keyIndex).toBe(0);
		expect(versions.map((version) => version.keyGeneration)).toEqual([1, 1]);
		expect(
			versions.map((version) => decrypt(Uint8Array.fromBase64(version.content), newRing))
		).toEqual([
			{ value: { content: 'Version 1' }, keyIndex: 0 },
			{ value: { content: 'Version 2' }, keyIndex: 0 }
		]);
	});

	it('goes on with the other notes when one changed meanwhile', async () => {
		const user = await unlockedUser();
		const ring = keys.generateNoteKey();
		const note = (generation: number) => ({
			content: b64(encrypt({ content: 'x' }, ring)),
			noteKey: b64(keys.seal(ring, user.publicKey)),
			tags: null,
			tagsUpdatedAt: null,
			updatedAt: new Date().toISOString(),
			deletedAt: null,
			keyGeneration: generation
		});
		const member = [{ userId: user.id, publicKey: b64(user.publicKey) }];
		const server = fakeServer({
			'GET /api/user/keys/upkeep': () =>
				json({
					...NOTHING_TO_DO,
					rotate: [
						{ noteId: 'changed', keyGeneration: 0, members: member },
						{ noteId: 'gone', keyGeneration: 0, members: member },
						{ noteId: 'fine', keyGeneration: 0, members: member }
					]
				}),
			// Rotated elsewhere meanwhile: not as listed, so it's left alone.
			'GET /api/notes/changed': () => json(note(1)),
			'GET /api/notes/gone': () => json({ message: 'Not found' }, 404),
			'GET /api/notes/fine': () => json(note(0)),
			'POST /api/notes/fine/key': () => json({ keyGeneration: 1 }),
			'GET /api/notes/fine/versions': () => json({ since: null, versions: [] })
		});

		expect(await runKeyUpkeep(user.id, user.privateKey)).toEqual({ changed: true, more: false });
		expect(server.requests.map((request) => request.route)).not.toContain(
			'POST /api/notes/changed/key'
		);
		expect(server.bodiesOf('POST /api/notes/fine/key')).toHaveLength(1);
	});

	it('seals note keys again in batches, and goes on when one is refused', async () => {
		const user = await unlockedUser('upgraded');
		const reseal = Array.from({ length: RESEAL_BATCH * 2 + 1 }, (_, i) => ({
			noteId: `note-${i}`,
			noteKey: b64(keys.seal(keys.generateNoteKey(), user.legacyPublicKey!))
		}));
		const ring = keys.generateNoteKey();
		let batches = 0;
		const server = fakeServer({
			'GET /api/user/keys/upkeep': () =>
				json({
					...NOTHING_TO_DO,
					reseal,
					rotate: [
						{
							noteId: 'exposed',
							keyGeneration: 0,
							members: [{ userId: user.id, publicKey: b64(user.publicKey) }]
						}
					]
				}),
			// The first batch is refused, e.g. as too big: the others, and the rotation, still go.
			'POST /api/user/keys/reseal': (body) =>
				++batches === 1
					? json({ message: 'Payload too large' }, 413)
					: json({ resealed: (body as { noteKeys: unknown[] }).noteKeys.length }),
			'GET /api/notes/exposed': () =>
				json({
					content: b64(encrypt({ content: 'x' }, ring)),
					noteKey: b64(keys.seal(ring, user.publicKey)),
					tags: null,
					tagsUpdatedAt: null,
					updatedAt: new Date().toISOString(),
					deletedAt: null,
					keyGeneration: 0
				}),
			'POST /api/notes/exposed/key': () => json({ keyGeneration: 1 }),
			'GET /api/notes/exposed/versions': () => json({ since: null, versions: [] })
		});

		expect(await runKeyUpkeep(user.id, user.privateKey)).toEqual({ changed: true, more: false });

		const sent = server.bodiesOf('POST /api/user/keys/reseal') as { noteKeys: unknown[] }[];
		expect(sent.map((batch) => batch.noteKeys.length)).toEqual([RESEAL_BATCH, RESEAL_BATCH, 1]);
		expect(server.bodiesOf('POST /api/notes/exposed/key')).toHaveLength(1);
	});

	it('stops when offline', async () => {
		const user = await unlockedUser();
		vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
		await expect(runKeyUpkeep(user.id, user.privateKey)).rejects.toThrow(
			'Could not reach the server'
		);
	});
});
