import { describe, expect, it, vi } from 'vitest';
import { rotateNoteKeyRing } from '#lib/keys.js';
import {
	b64,
	createNote,
	createUser,
	db,
	encryptJson,
	keyRing,
	keys,
	sealFor,
	storedAccess,
	storedNote,
	storedVersions
} from './testing/fixtures';
import {
	findUserKeys,
	isSealedWithX25519,
	noteKeyProblem,
	selectUserNotes,
	toNoteJson,
	upsertShare,
	usesCurrentKey,
	writeNote
} from './notes';
import { keepPreviousVersion } from './history';
import { eq } from 'drizzle-orm';
import { noteHistory, notes } from './db/schema';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

const content = (ring: Uint8Array) => b64(encryptJson({ content: 'Hi', meta: {} }, ring));

describe('noteKeyProblem', () => {
	it('takes a ring sealed for the user’s key, with as many keys as the note has', () => {
		const alice = createUser('xwing');
		const keysOfAlice = findUserKeys(db, alice.id)!;
		expect(noteKeyProblem(sealFor(alice, keyRing(0)), keysOfAlice, 0)).toBeNull();
		expect(noteKeyProblem(sealFor(alice, keyRing(3)), keysOfAlice, 3)).toBeNull();
	});

	it('takes X25519 boxes only from users who have or had an X25519 key', () => {
		const old = createUser('x25519');
		const upgraded = createUser('upgraded');
		const fresh = createUser('xwing');
		const x25519Box = sealFor(old, keyRing());
		expect(noteKeyProblem(x25519Box, findUserKeys(db, old.id)!, 0)).toBeNull();
		expect(
			noteKeyProblem(sealFor(upgraded, keyRing(), true), findUserKeys(db, upgraded.id)!, 0)
		).toBeNull();
		expect(noteKeyProblem(x25519Box, findUserKeys(db, fresh.id)!, 0)).toEqual({
			status: 409,
			message: expect.any(String)
		});
		expect(noteKeyProblem(sealFor(fresh, keyRing()), findUserKeys(db, old.id)!, 0)?.status).toBe(
			409
		);
	});

	it('refuses a ring with the wrong number of keys, as the note’s key changed meanwhile', () => {
		const alice = createUser('xwing');
		const problem = noteKeyProblem(sealFor(alice, keyRing(0)), findUserKeys(db, alice.id)!, 1);
		expect(problem?.status).toBe(409);
	});

	it('refuses what isn’t a sealed key ring', () => {
		const alice = createUser('xwing');
		const own = findUserKeys(db, alice.id)!;
		expect(noteKeyProblem('not base64!', own, 0)?.status).toBe(400);
		expect(noteKeyProblem(42, own, 0)?.status).toBe(400);
		expect(noteKeyProblem(b64(new Uint8Array(50)), own, 0)?.status).toBe(400);
	});
});

describe('usesCurrentKey', () => {
	it('takes writes that don’t say, from apps from before key rotation, only for the first key', () => {
		expect(usesCurrentKey(undefined, 0)).toBe(true);
		expect(usesCurrentKey(undefined, 1)).toBe(false);
		expect(usesCurrentKey(1, 1)).toBe(true);
		expect(usesCurrentKey(0, 1)).toBe(false);
		expect(usesCurrentKey(2, 1)).toBe(false);
	});
});

describe('writeNote, creating a note', () => {
	const create = (userId: string, body: Record<string, unknown>) =>
		db.transaction((tx) => writeNote(tx, userId, crypto.randomUUID(), body));

	it('takes a key ring of one, sealed for the creator with X-Wing, as not exposed', () => {
		const alice = createUser('xwing');
		const ring = keyRing();
		const id = crypto.randomUUID();
		const result = db.transaction((tx) =>
			writeNote(tx, alice.id, id, {
				content: content(ring),
				noteKey: sealFor(alice, ring),
				createdAt: Date.now(),
				updatedAt: Date.now()
			})
		);
		expect(result.status).toBe(200);
		expect(storedNote(id)).toMatchObject({ keyGeneration: 0, keyExposed: false });
	});

	it('marks a note whose key was sealed with X25519 as exposed, to rotate later', () => {
		const alice = createUser('upgraded');
		const ring = keyRing();
		const id = crypto.randomUUID();
		db.transaction((tx) =>
			writeNote(tx, alice.id, id, {
				content: content(ring),
				noteKey: sealFor(alice, ring, true),
				createdAt: Date.now(),
				updatedAt: Date.now()
			})
		);
		expect(storedNote(id).keyExposed).toBe(true);
	});

	it('refuses keys the creator can’t open, rings of more than one key, and other generations', () => {
		const alice = createUser('xwing');
		const ring = keyRing();
		const body = {
			content: content(ring),
			createdAt: Date.now(),
			updatedAt: Date.now()
		};
		expect(create(alice.id, { ...body, noteKey: 'garbage' }).status).toBe(400);
		expect(create(alice.id, { ...body, noteKey: sealFor(createUser('x25519'), ring) }).status).toBe(
			400
		);
		expect(create(alice.id, { ...body, noteKey: sealFor(alice, keyRing(1)) }).status).toBe(400);
		expect(
			create(alice.id, { ...body, noteKey: sealFor(alice, ring), keyGeneration: 1 }).status
		).toBe(400);
		expect(
			create(alice.id, { ...body, noteKey: sealFor(alice, ring), keyGeneration: 'x' }).status
		).toBe(400);
	});
});

describe('notes as listed', () => {
	it('say their key generation, so devices know which key to write with', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 2 });
		const [row] = selectUserNotes(alice.id, note.id).all();
		expect(toNoteJson(row)).toMatchObject({ id: note.id, keyGeneration: 2 });
	});
});

describe('keepPreviousVersion', () => {
	it('keeps the version with the key generation it’s encrypted with', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 1 });
		db.insert(noteHistory).values({ userId: alice.id, enabledAt: 1 }).run();
		db.transaction((tx) => {
			const [row] = selectUserNotes(alice.id, note.id, tx).all();
			keepPreviousVersion(tx, row, new Date(), 'always');
		});
		expect(storedVersions(note.id).map((version) => version.keyGeneration)).toEqual([1]);
	});
});

describe('upsertShare', () => {
	it('shares the note’s ring sealed for the recipient’s key', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const note = createNote(alice);
		const problem = db.transaction((tx) =>
			upsertShare(tx, note.id, bob.id, sealFor(bob, note.ring), 'view')
		);
		expect(problem).toBeNull();
		expect(storedAccess(note.id, bob.id)).toMatchObject({ permissions: 'view' });
		expect(storedNote(note.id).keyExposed).toBe(false);
	});

	it('marks the note to rotate when shared with someone who hasn’t upgraded yet', () => {
		const alice = createUser('xwing');
		const carol = createUser('x25519');
		const note = createNote(alice);
		expect(
			db.transaction((tx) => upsertShare(tx, note.id, carol.id, sealFor(carol, note.ring), 'edit'))
		).toBeNull();
		expect(storedNote(note.id).keyExposed).toBe(true);
		expect(isSealedWithX25519(storedAccess(note.id, carol.id)!.noteKey)).toBe(true);
	});

	it('takes a share sealed to the old key of someone who upgraded meanwhile', () => {
		const alice = createUser('xwing');
		const bob = createUser('upgraded');
		const note = createNote(alice);
		const problem = db.transaction((tx) =>
			upsertShare(tx, note.id, bob.id, sealFor(bob, note.ring, true), 'edit')
		);
		expect(problem).toBeNull();
		// It's still opened with the X25519 key Bob kept, and sealed again by his app.
		expect(
			keys.open(Buffer.from(storedAccess(note.id, bob.id)!.noteKey, 'base64'), bob.privateKey).kind
		).toBe('x25519');
	});

	it('refuses a key the recipient can’t open, or of the note’s earlier key generation', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const note = createNote(alice, { generation: 1 });
		const tryShare = (noteKey: string) =>
			db.transaction((tx) => upsertShare(tx, note.id, bob.id, noteKey, 'edit'));

		expect(tryShare(sealFor(createUser('x25519'), note.ring))?.status).toBe(409);
		expect(tryShare(sealFor(bob, note.ring.subarray(32)))?.status).toBe(409);
		expect(tryShare('garbage')?.status).toBe(400);
		expect(storedAccess(note.id, bob.id)).toBeUndefined();

		expect(tryShare(sealFor(bob, note.ring))).toBeNull();
	});

	it('takes the rotated ring once the note’s key was rotated', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const note = createNote(alice, { generation: 0 });
		db.update(notes).set({ keyGeneration: 1 }).where(eq(notes.id, note.id)).run();
		const rotated = rotateNoteKeyRing(note.ring, keys.generateNoteKey());
		expect(
			db.transaction((tx) => upsertShare(tx, note.id, bob.id, sealFor(bob, rotated), 'edit'))
		).toBeNull();
	});
});
