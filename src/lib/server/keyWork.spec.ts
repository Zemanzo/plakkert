import { describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { publicKeyKind } from '#lib/keys.js';
import {
	fromBase64,
	prepareReseals,
	prepareRotation,
	prepareVersionReencryption,
	reencryptIfStale,
	resealIfX25519,
	toBase64,
	VERSION_BATCH_BYTES,
	type StoredNote,
	type StoredVersion
} from '#lib/client/keys/KeyWork.js';
import {
	addVersion,
	b64,
	createNote,
	createUser,
	db,
	decryptJson,
	encryptJson,
	keyRing,
	keys,
	openFor,
	sealFor,
	storedAccess,
	storedNote,
	storedVersions,
	type TestUser
} from './testing/fixtures';
import { userNotes } from './db/schema';
import { keyUpkeep, reencryptVersions, resealNoteKeys, rotateNoteKey } from './keys';
import { selectUserNotes, toNoteJson, writeNote, writeTags } from './notes';
import { listVersions, setHistoryEnabled } from './history';

// What the app works out in `#lib/client/keys/KeyWork.js`, against what the server makes of it:
// sealing note keys again, rotating them, and encrypting history again, start to end.

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

/** The note as the app gets it from `GET /api/notes/[id]`. */
async function fetchNote(member: TestUser, noteId: string): Promise<StoredNote> {
	const [row] = await selectUserNotes(member.id, noteId);
	return JSON.parse(JSON.stringify(toNoteJson(row)));
}

/** The note's history as the app gets it from `GET /api/notes/[id]/versions`. */
const fetchVersions = (member: TestUser, noteId: string) =>
	listVersions(member.id, noteId)!.versions as StoredVersion[];

const textOf = (encrypted: Uint8Array, ring: Uint8Array) =>
	(decryptJson(encrypted, ring).value as { content: string }).content;

describe('base64', () => {
	it('round-trips content bigger than one chunk', () => {
		const bytes = keys.encryptWithNoteKey('x'.repeat(200_000), keyRing());
		const encoded = toBase64(bytes);
		expect(encoded).toBe(b64(bytes));
		expect(fromBase64(encoded)).toEqual(bytes);
	});
});

describe('sealing note keys again', () => {
	it('seals what the server lists again with X-Wing, which the server then takes', () => {
		const alice = createUser('upgraded');
		const own = createNote(alice, { sealWithX25519: true });
		const shared = createNote(createUser('x25519'), { members: [alice], sealWithX25519: true });
		const reseal = keyUpkeep(alice.id).reseal;
		expect(reseal.map((item) => item.noteId).sort()).toEqual([own.id, shared.id].sort());

		const prepared = prepareReseals(keys, reseal, alice.privateKey);
		expect(prepared).toHaveLength(2);
		expect(resealNoteKeys(alice.id, prepared)).toBe(2);

		for (const note of [own, shared]) {
			const { message, kind } = openFor(alice, storedAccess(note.id, alice.id)!.noteKey);
			expect(kind).toBe('xwing');
			expect(message).toEqual(note.ring);
		}
		expect(keyUpkeep(alice.id).reseal).toEqual([]);
	});

	it('keeps the whole ring of a note whose key was rotated', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { generation: 3, sealWithX25519: true });
		const prepared = prepareReseals(keys, keyUpkeep(alice.id).reseal, alice.privateKey);
		expect(resealNoteKeys(alice.id, prepared)).toBe(1);
		expect(openFor(alice, storedAccess(note.id, alice.id)!.noteKey).message).toEqual(note.ring);
	});

	it('leaves out what is already X-Wing, or doesn’t open', () => {
		const alice = createUser('upgraded');
		const xwing = { noteId: 'a', noteKey: sealFor(alice, keyRing()) };
		const someoneElses = { noteId: 'b', noteKey: sealFor(createUser('x25519'), keyRing()) };
		const notARing = {
			noteId: 'c',
			noteKey: b64(keys.seal(new Uint8Array(5), alice.legacyPublicKey!))
		};
		expect(prepareReseals(keys, [xwing, someoneElses, notARing], alice.privateKey)).toEqual([]);
	});

	it('does nothing before the user has an X-Wing key pair', () => {
		const alice = createUser('x25519');
		const item = { noteId: 'a', noteKey: sealFor(alice, keyRing()) };
		expect(prepareReseals(keys, [item], alice.privateKey)).toEqual([]);
	});

	it('is taken once: then the stored key isn’t what was sealed again anymore', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { sealWithX25519: true });
		const prepared = prepareReseals(keys, keyUpkeep(alice.id).reseal, alice.privateKey);
		db.transaction((tx) =>
			writeNote(tx, alice.id, note.id, {
				content: b64(encryptJson({ content: 'Edited' }, note.ring)),
				updatedAt: Date.now()
			})
		);
		// Changing the content doesn't change the key: it's still taken.
		expect(resealNoteKeys(alice.id, prepared)).toBe(1);
		// But a second time, `from` isn't what's stored anymore.
		expect(resealNoteKeys(alice.id, prepared)).toBe(0);
	});
});

describe('rotating a note’s key', () => {
	it('rotates an exposed note for everyone who has it', async () => {
		const alice = createUser('upgraded');
		const bob = createUser('xwing');
		const note = createNote(alice, {
			text: 'Secret',
			exposed: true,
			members: [bob],
			ownerTags: 'mine',
			memberTags: 'bobs'
		});
		const [item] = keyUpkeep(alice.id).rotate;
		expect(item).toMatchObject({ noteId: note.id, keyGeneration: 0 });
		expect(item.members.map((member) => member.userId).sort()).toEqual([alice.id, bob.id].sort());

		const rotation = prepareRotation(
			keys,
			item,
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		expect(rotation).not.toBeNull();
		expect(rotateNoteKey(alice.id, note.id, rotation.body)).toEqual({
			status: 200,
			body: { keyGeneration: 1 }
		});

		const stored = storedNote(note.id);
		expect(stored).toMatchObject({ keyGeneration: 1, keyExposed: false });
		expect(stored.updatedAt).toEqual(note.updatedAt);
		for (const member of [alice, bob]) {
			const { message, kind } = openFor(member, storedAccess(note.id, member.id)!.noteKey);
			expect(kind).toBe('xwing');
			expect(message).toEqual(rotation.ring);
		}
		// The new key is in front, the old one after it.
		expect(rotation.ring.subarray(32)).toEqual(note.ring);
		expect(decryptJson(stored.content as Buffer, rotation.ring)).toMatchObject({ keyIndex: 0 });
		expect(textOf(stored.content as Buffer, rotation.ring)).toBe('Secret');
		const aliceTags = storedAccess(note.id, alice.id)!.tags as Buffer;
		expect(decryptJson(aliceTags, rotation.ring)).toEqual({
			value: { tags: { mine: 1 } },
			keyIndex: 0
		});
		// Bob's tags are his own business: his app encrypts them again, with the old key still there.
		const bobTags = storedAccess(note.id, bob.id)!.tags as Buffer;
		expect(decryptJson(bobTags, rotation.ring)).toEqual({
			value: { tags: { bobs: 1 } },
			keyIndex: 1
		});
		expect(keyUpkeep(alice.id).rotate).toEqual([]);
	});

	it('rotates again with a longer ring, which still opens what came before', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 2, exposed: true });
		const [item] = keyUpkeep(alice.id).rotate;
		const rotation = prepareRotation(
			keys,
			item,
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		expect(rotateNoteKey(alice.id, note.id, rotation.body).status).toBe(200);
		expect(rotation.ring.length).toBe(4 * 32);
		expect(storedNote(note.id).keyGeneration).toBe(3);
	});

	it('rotates a note whose tags an earlier app stored empty, as one without tags', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true });
		db.update(userNotes)
			.set({ tags: Buffer.alloc(0), tagsUpdatedAt: new Date(note.updatedAt.getTime() + 1000) })
			.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, alice.id)))
			.run();
		const stored = await fetchNote(alice, note.id);
		expect(stored.tags).toBe('');

		const [item] = keyUpkeep(alice.id).rotate;
		const rotation = prepareRotation(keys, item, stored, alice.privateKey)!;
		expect(rotation.body.tags).toBeNull();
		expect(rotateNoteKey(alice.id, note.id, rotation.body)).toEqual({
			status: 200,
			body: { keyGeneration: 1 }
		});
		expect(keyUpkeep(alice.id).rotate).toEqual([]);
	});

	it('waits for everyone who has the note to have an X-Wing key pair', () => {
		const alice = createUser('upgraded');
		createNote(alice, { exposed: true, members: [createUser('x25519')] });
		expect(keyUpkeep(alice.id)).toMatchObject({ rotate: [], waiting: 1 });
	});

	it('leaves a note that isn’t as the server listed it anymore', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true });
		const [item] = keyUpkeep(alice.id).rotate;
		const fetched = await fetchNote(alice, note.id);
		const old = createUser('x25519');
		expect(
			prepareRotation(keys, { ...item, keyGeneration: 1 }, fetched, alice.privateKey)
		).toBeNull();
		expect(
			prepareRotation(
				keys,
				item,
				{ ...fetched, deletedAt: new Date().toISOString() },
				alice.privateKey
			)
		).toBeNull();
		expect(prepareRotation(keys, item, { ...fetched, content: null }, alice.privateKey)).toBeNull();
		const withOld = {
			...item,
			members: [...item.members, { userId: old.id, publicKey: b64(old.publicKey) }]
		};
		expect(prepareRotation(keys, withOld, fetched, alice.privateKey)).toBeNull();
	});

	it('is refused when the note changed between preparing and sending', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true });
		const [item] = keyUpkeep(alice.id).rotate;
		const rotation = prepareRotation(
			keys,
			item,
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		db.transaction((tx) =>
			writeNote(tx, alice.id, note.id, {
				content: b64(encryptJson({ content: 'Edited' }, note.ring)),
				updatedAt: Date.now()
			})
		);
		expect(rotateNoteKey(alice.id, note.id, rotation.body)).toMatchObject({
			status: 409,
			body: { code: 'NOTE_CHANGED' }
		});
		expect(storedNote(note.id).keyGeneration).toBe(0);
		// The next time, it's prepared from the edited note, and goes through.
		const again = prepareRotation(
			keys,
			keyUpkeep(alice.id).rotate[0],
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		expect(rotateNoteKey(alice.id, note.id, again.body).status).toBe(200);
		expect(textOf(storedNote(note.id).content as Buffer, again.ring)).toBe('Edited');
	});

	it('is refused when someone got the note between preparing and sending', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true });
		const [item] = keyUpkeep(alice.id).rotate;
		const rotation = prepareRotation(
			keys,
			item,
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		const carol = createUser('xwing');
		db.insert(userNotes)
			.values({
				userId: carol.id,
				noteId: note.id,
				noteKey: sealFor(carol, note.ring),
				permissions: 'view',
				changedAt: 2
			})
			.run();
		expect(rotateNoteKey(alice.id, note.id, rotation.body)).toMatchObject({
			status: 409,
			body: { code: 'MEMBERS_CHANGED' }
		});
		expect(storedNote(note.id).keyGeneration).toBe(0);
		expect(keyUpkeep(alice.id).rotate[0].members).toHaveLength(2);
	});
});

describe('writing after a rotation', () => {
	it('refuses a change encrypted with the old key, and takes it encrypted again', async () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true, ownerTags: 'mine' });
		const rotation = prepareRotation(
			keys,
			keyUpkeep(alice.id).rotate[0],
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		rotateNoteKey(alice.id, note.id, rotation.body);

		// A device that didn't sync yet edits with the old ring, and says it has the old generation.
		const stale = keys.encryptWithNoteKey(JSON.stringify({ content: 'Offline edit' }), note.ring);
		const updatedAt = Date.now();
		const refused = db.transaction((tx) =>
			writeNote(tx, alice.id, note.id, { content: b64(stale), updatedAt, keyGeneration: 0 })
		);
		expect(refused).toMatchObject({ status: 409, note: { keyGeneration: 1 } });

		// It takes the new ring from what came back, and sends the same, encrypted with it.
		const ring = openFor(alice, (refused as { note: { noteKey: string } }).note.noteKey).message;
		const current = keys.reencryptWithNoteKey(stale, ring);
		expect(current).not.toBe(stale);
		const stored = db.transaction((tx) =>
			writeNote(tx, alice.id, note.id, { content: b64(current), updatedAt, keyGeneration: 1 })
		);
		expect(stored.status).toBe(200);
		expect(decryptJson(storedNote(note.id).content as Buffer, ring)).toMatchObject({ keyIndex: 0 });

		// Tags too.
		const tags = keys.encryptWithNoteKey(JSON.stringify({ tags: { other: 1 } }), note.ring);
		const tagsAt = Date.now() + 1;
		expect(
			db.transaction((tx) =>
				writeTags(tx, alice.id, note.id, { tags: b64(tags), updatedAt: tagsAt, keyGeneration: 0 })
			)
		).toMatchObject({ status: 409 });
		const tagsAgain = reencryptIfStale(keys, tags, ring)!;
		expect(
			db.transaction((tx) =>
				writeTags(tx, alice.id, note.id, {
					tags: b64(tagsAgain),
					updatedAt: tagsAt,
					keyGeneration: 1
				})
			).status
		).toBe(200);
	});
});

describe('encrypting history again', () => {
	it('encrypts what the server lists again, after which there is nothing left', async () => {
		const alice = createUser('xwing');
		setHistoryEnabled(alice.id, true);
		const note = createNote(alice, { exposed: true });
		const rotation = prepareRotation(
			keys,
			keyUpkeep(alice.id).rotate[0],
			await fetchNote(alice, note.id),
			alice.privateKey
		)!;
		rotateNoteKey(alice.id, note.id, rotation.body);
		const now = Date.now();
		addVersion(note.id, note.ring, { at: new Date(now - 3000), text: 'First' });
		addVersion(note.id, note.ring, { at: new Date(now - 2000), text: 'Second' });
		addVersion(note.id, rotation.ring, {
			at: new Date(now - 1000),
			text: 'Third',
			keyGeneration: 1
		});
		expect(keyUpkeep(alice.id).versions).toEqual([note.id]);

		const fetched = await fetchNote(alice, note.id);
		const ring = openFor(alice, fetched.noteKey).message;
		const batches = prepareVersionReencryption(
			keys,
			ring,
			fetched.keyGeneration!,
			fetchVersions(alice, note.id)
		);
		expect(batches).toHaveLength(1);
		expect(batches[0].versions).toHaveLength(2);
		for (const batch of batches) {
			expect(reencryptVersions(alice.id, note.id, batch)).toEqual({
				status: 200,
				body: { updated: 2 }
			});
		}

		const versions = storedVersions(note.id);
		expect(versions.map((version) => version.keyGeneration)).toEqual([1, 1, 1]);
		expect(versions.map((version) => textOf(version.content as Buffer, ring))).toEqual([
			'First',
			'Second',
			'Third'
		]);
		for (const version of versions) {
			expect(decryptJson(version.content as Buffer, ring).keyIndex).toBe(0);
		}
		expect(keyUpkeep(alice.id).versions).toEqual([]);
	});

	it('splits a long history into requests the server takes', () => {
		const ring = keyRing(1);
		const old = ring.subarray(32);
		const big = 'x'.repeat(60_000);
		const versions: StoredVersion[] = Array.from({ length: 10 }, (_, i) => ({
			updatedAt: i,
			content: b64(keys.encryptWithNoteKey(big, old)),
			keyGeneration: 0
		}));
		const batches = prepareVersionReencryption(keys, ring, 1, versions);
		expect(batches.length).toBeGreaterThan(1);
		expect(batches.flatMap((batch) => batch.versions.map((version) => version.updatedAt))).toEqual(
			versions.map((version) => version.updatedAt)
		);
		for (const batch of batches) {
			const size = batch.versions.reduce((sum, version) => sum + version.content.length, 0);
			expect(size <= VERSION_BATCH_BYTES || batch.versions.length === 1).toBe(true);
			expect(batch.keyGeneration).toBe(1);
		}
	});

	it('leaves versions that are current, or can’t be decrypted', () => {
		const ring = keyRing(1);
		const versions: StoredVersion[] = [
			{ updatedAt: 1, content: b64(keys.encryptWithNoteKey('current', ring)), keyGeneration: 1 },
			{ updatedAt: 2, content: b64(keys.encryptWithNoteKey('other', keyRing())), keyGeneration: 0 },
			{ updatedAt: 3, content: b64(keys.encryptWithNoteKey('old', ring.subarray(32))) }
		];
		const batches = prepareVersionReencryption(keys, ring, 1, versions);
		expect(batches).toHaveLength(1);
		expect(batches[0].versions.map((version) => version.updatedAt)).toEqual([3]);
	});

	it('has nothing to send when nothing is stale', () => {
		const ring = keyRing(1);
		expect(prepareVersionReencryption(keys, ring, 1, [])).toEqual([]);
	});
});

describe('what’s kept on the device', () => {
	it('encrypts again only what has an earlier key', () => {
		const ring = keyRing(2);
		const current = keys.encryptWithNoteKey('now', ring);
		expect(reencryptIfStale(keys, current, ring)).toBeNull();
		const old = keys.encryptWithNoteKey('then', ring.subarray(64));
		const again = reencryptIfStale(keys, old, ring)!;
		expect(keys.decryptWithNoteKey(again, ring)).toMatchObject({ keyIndex: 0 });
		expect(() => reencryptIfStale(keys, keys.encryptWithNoteKey('?', keyRing()), ring)).toThrow();
	});

	it('seals settings again only when they’re sealed with X25519', () => {
		const alice = createUser('upgraded');
		const settings = new TextEncoder().encode('{"tagOrder":[]}');
		const old = keys.seal(settings, alice.legacyPublicKey!);
		const resealed = resealIfX25519(keys, old, alice.privateKey)!;
		expect(keys.open(resealed, alice.privateKey)).toEqual({ message: settings, kind: 'xwing' });
		expect(resealIfX25519(keys, resealed, alice.privateKey)).toBeNull();
		expect(publicKeyKind(keys.publicKeyOf(alice.privateKey))).toBe('xwing');
	});

	it('doesn’t seal settings again before the user has an X-Wing key pair', () => {
		const alice = createUser('x25519');
		const old = keys.seal(new Uint8Array([1, 2, 3]), alice.publicKey);
		expect(resealIfX25519(keys, old, alice.privateKey)).toBeNull();
		expect(() => resealIfX25519(keys, old, createUser('upgraded').privateKey)).toThrow();
	});
});
