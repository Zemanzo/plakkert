import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_NOTE_KEYS, NOTE_KEY_BYTES, rotateNoteKeyRing, XWING } from '#lib/keys.js';
import {
	addGrant,
	addVersion,
	b64,
	createNote,
	createUser,
	db,
	decryptJson,
	encryptJson,
	grantsOf,
	keys,
	openFor,
	sealFor,
	storedAccess,
	storedNote,
	storedUser,
	storedVersions,
	unb64,
	type TestNote,
	type TestUser
} from './testing/fixtures';
import {
	applyKeyPairUpgrade,
	keyUpkeep,
	parseKeyPairUpgrade,
	parseReseals,
	parseRotation,
	parseVersionReencryption,
	reencryptVersions,
	resealNoteKeys,
	rotateNoteKey,
	signUpKeysProblem,
	type Rotation
} from './keys';
import { writeNote, writeTags } from './notes';
import { storeVersion } from './history';
import { and, eq } from 'drizzle-orm';
import { noteHistory, userNotes } from './db/schema';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

const xwingPublicKey = () => b64(keys.generateKeyPair().publicKey);
const x25519PublicKey = () => b64(new Uint8Array(32).fill(9));

describe('parseKeyPairUpgrade', () => {
	it('takes an X-Wing public key and the X25519 one it replaces', () => {
		const upgrade = { publicKey: xwingPublicKey(), legacyPublicKey: x25519PublicKey() };
		expect(parseKeyPairUpgrade({ ...upgrade, other: 1 })).toEqual(upgrade);
	});

	it('refuses keys of the wrong kind, the wrong way around, or that aren’t keys', () => {
		const xwing = xwingPublicKey();
		const x25519 = x25519PublicKey();
		for (const body of [
			{ publicKey: x25519, legacyPublicKey: x25519 },
			{ publicKey: xwing, legacyPublicKey: xwing },
			{ publicKey: x25519, legacyPublicKey: xwing },
			{ publicKey: 'not base64!', legacyPublicKey: x25519 },
			{ publicKey: xwing },
			{ legacyPublicKey: x25519 },
			{ publicKey: b64(new Uint8Array(1217)), legacyPublicKey: x25519 },
			null,
			[]
		]) {
			expect(parseKeyPairUpgrade(body), JSON.stringify(body)?.slice(0, 80)).toHaveProperty(
				'problem'
			);
		}
	});
});

describe('signUpKeysProblem', () => {
	it('takes X-Wing keys, X25519 keys of older apps, and X-Wing keys with an X25519 one', () => {
		expect(signUpKeysProblem({ publicKey: xwingPublicKey() })).toBeNull();
		expect(signUpKeysProblem({ publicKey: x25519PublicKey() })).toBeNull();
		expect(
			signUpKeysProblem({ publicKey: xwingPublicKey(), legacyPublicKey: x25519PublicKey() })
		).toBeNull();
		expect(signUpKeysProblem({ publicKey: xwingPublicKey(), legacyPublicKey: null })).toBeNull();
	});

	it('refuses what would lock the user out', () => {
		expect(signUpKeysProblem({ publicKey: 'x' })).not.toBeNull();
		expect(signUpKeysProblem({ publicKey: b64(new Uint8Array(40)) })).not.toBeNull();
		expect(signUpKeysProblem({})).not.toBeNull();
		expect(signUpKeysProblem(null)).not.toBeNull();
		expect(
			signUpKeysProblem({ publicKey: x25519PublicKey(), legacyPublicKey: x25519PublicKey() })
		).not.toBeNull();
		expect(
			signUpKeysProblem({ publicKey: xwingPublicKey(), legacyPublicKey: xwingPublicKey() })
		).not.toBeNull();
	});
});

describe('applyKeyPairUpgrade', () => {
	it('replaces the X25519 public key, keeps it as the legacy one, and drops MCP grants', () => {
		const alice = createUser('x25519');
		addGrant(alice);
		const upgrade = { publicKey: xwingPublicKey(), legacyPublicKey: b64(alice.publicKey) };
		expect(db.transaction((tx) => applyKeyPairUpgrade(tx, alice.id, upgrade))).toBe(1);
		const stored = storedUser(alice.id);
		expect(stored.publicKey).toBe(upgrade.publicKey);
		expect(stored.legacyPublicKey).toBe(b64(alice.publicKey));
		expect(grantsOf(alice.id)).toHaveLength(0);
	});

	it('does nothing when the account no longer has that X25519 key', () => {
		const alice = createUser('upgraded');
		addGrant(alice);
		const upgrade = { publicKey: xwingPublicKey(), legacyPublicKey: b64(alice.legacyPublicKey!) };
		expect(db.transaction((tx) => applyKeyPairUpgrade(tx, alice.id, upgrade))).toBeNull();
		expect(storedUser(alice.id).publicKey).toBe(b64(alice.publicKey));
		expect(grantsOf(alice.id)).toHaveLength(1);
	});

	it('leaves other users alone', () => {
		const alice = createUser('x25519');
		const bob = createUser('x25519');
		addGrant(bob);
		const upgrade = { publicKey: xwingPublicKey(), legacyPublicKey: b64(alice.publicKey) };
		db.transaction((tx) => applyKeyPairUpgrade(tx, alice.id, upgrade));
		expect(storedUser(bob.id).publicKey).toBe(b64(bob.publicKey));
		expect(grantsOf(bob.id)).toHaveLength(1);
	});
});

describe('keyUpkeep', () => {
	it('has nothing to do before the user has an X-Wing key pair', () => {
		const alice = createUser('x25519');
		createNote(alice, { exposed: true });
		expect(keyUpkeep(alice.id)).toEqual({ reseal: [], rotate: [], versions: [], waiting: 0 });
	});

	it('lists the user’s note keys still sealed with X25519, also of notes shared with them', () => {
		const alice = createUser('upgraded');
		const bob = createUser('upgraded');
		const own = createNote(alice, { sealWithX25519: true });
		const shared = createNote(bob, { members: [alice], sealWithX25519: true });
		const alreadyXwing = createNote(alice);

		const { reseal } = keyUpkeep(alice.id);
		expect(reseal.map((item) => item.noteId).sort()).toEqual([own.id, shared.id].sort());
		expect(reseal.find((item) => item.noteId === own.id)!.noteKey).toBe(
			storedAccess(own.id, alice.id)!.noteKey
		);
		expect(reseal.some((item) => item.noteId === alreadyXwing.id)).toBe(false);
	});

	it('lists own notes to rotate once everyone who has them has upgraded, with their keys', () => {
		const alice = createUser('xwing');
		const bob = createUser('upgraded');
		const carol = createUser('x25519');
		const ready = createNote(alice, { exposed: true, members: [bob] });
		createNote(alice, { exposed: true, members: [carol] });
		createNote(alice, { exposed: false });
		createNote(alice, { exposed: true, deleted: true });
		createNote(bob, { exposed: true, members: [alice] });

		const { rotate, waiting } = keyUpkeep(alice.id);
		expect(rotate).toHaveLength(1);
		expect(rotate[0].noteId).toBe(ready.id);
		expect(rotate[0].keyGeneration).toBe(0);
		expect(rotate[0].members).toEqual(
			expect.arrayContaining([
				{ userId: alice.id, publicKey: b64(alice.publicKey) },
				{ userId: bob.id, publicKey: b64(bob.publicKey) }
			])
		);
		expect(rotate[0].members).toHaveLength(2);
		expect(waiting).toBe(1);
	});

	it('lists own notes with history from before their key was rotated', () => {
		const alice = createUser('xwing');
		const stale = createNote(alice, { generation: 1 });
		addVersion(stale.id, stale.ring, { at: new Date(1000), keyGeneration: 0 });
		const current = createNote(alice, { generation: 1 });
		addVersion(current.id, current.ring, { at: new Date(1000), keyGeneration: 1 });

		expect(keyUpkeep(alice.id).versions).toEqual([stale.id]);
	});
});

describe('parseReseals', () => {
	it('takes a batch of note keys, with what they were', () => {
		const item = { noteId: 'n', from: 'AAAA', noteKey: 'BBBB' };
		expect(parseReseals({ noteKeys: [item] })).toEqual([item]);
	});

	it('refuses big batches, and items that aren’t complete', () => {
		const item = { noteId: 'n', from: 'AAAA', noteKey: 'BBBB' };
		expect(parseReseals({ noteKeys: Array(201).fill(item) })).toHaveProperty('problem');
		expect(parseReseals({ noteKeys: [{ ...item, from: undefined }] })).toHaveProperty('problem');
		expect(parseReseals({ noteKeys: [{ ...item, noteKey: 'not base64!' }] })).toHaveProperty(
			'problem'
		);
		expect(parseReseals({})).toHaveProperty('problem');
	});
});

describe('resealNoteKeys', () => {
	function resealedFor(member: TestUser, noteId: string) {
		const from = storedAccess(noteId, member.id)!.noteKey;
		const ring = openFor(member, from).message;
		return { noteId, from, noteKey: sealFor(member, ring) };
	}

	it('replaces keys sealed with X25519 with the same ring sealed with X-Wing', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { sealWithX25519: true });
		const before = storedAccess(note.id, alice.id)!;

		expect(resealNoteKeys(alice.id, [resealedFor(alice, note.id)])).toBe(1);

		const after = storedAccess(note.id, alice.id)!;
		expect(after.changedAt).toBeGreaterThan(before.changedAt);
		const opened = openFor(alice, after.noteKey);
		expect(opened.kind).toBe('xwing');
		expect(opened.message).toEqual(note.ring);
		expect(keyUpkeep(alice.id).reseal).toHaveLength(0);
	});

	it('leaves a key that changed meanwhile, e.g. when the note was shared again', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { sealWithX25519: true });
		const reseal = resealedFor(alice, note.id);
		const reshared = sealFor(alice, note.ring, true);
		db.update(userNotes)
			.set({ noteKey: reshared })
			.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, alice.id)))
			.run();
		expect(resealNoteKeys(alice.id, [reseal])).toBe(0);
		expect(storedAccess(note.id, alice.id)!.noteKey).toBe(reshared);
	});

	it('only takes X-Wing boxes, with as many keys as before', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { sealWithX25519: true });
		const from = storedAccess(note.id, alice.id)!.noteKey;
		const stillX25519 = { noteId: note.id, from, noteKey: sealFor(alice, note.ring, true) };
		const moreKeys = {
			noteId: note.id,
			from,
			noteKey: sealFor(alice, rotateNoteKeyRing(note.ring, keys.generateNoteKey()))
		};
		expect(resealNoteKeys(alice.id, [stillX25519, moreKeys])).toBe(0);
		expect(storedAccess(note.id, alice.id)!.noteKey).toBe(from);
	});

	it('only replaces the user’s own keys', () => {
		const alice = createUser('upgraded');
		const bob = createUser('upgraded');
		const note = createNote(bob, { members: [alice], sealWithX25519: true });
		const bobs = resealedFor(bob, note.id);
		expect(resealNoteKeys(alice.id, [bobs])).toBe(0);
		expect(storedAccess(note.id, bob.id)!.noteKey).toBe(bobs.from);
	});

	it('does nothing for a user without an X-Wing key pair', () => {
		const alice = createUser('x25519');
		const note = createNote(alice);
		const from = storedAccess(note.id, alice.id)!.noteKey;
		const xwing = keys.generateKeyPair();
		expect(
			resealNoteKeys(alice.id, [
				{ noteId: note.id, from, noteKey: b64(keys.seal(note.ring, xwing.publicKey)) }
			])
		).toBe(0);
	});
});

/** What the owner's app does to rotate a note's key: as `KeyUpkeep.ts`, from what's stored. */
function rotationOf(
	owner: TestUser,
	noteId: string,
	members: TestUser[]
): Rotation & { ring: Uint8Array } {
	const note = storedNote(noteId);
	const access = storedAccess(noteId, owner.id)!;
	const oldRing = openFor(owner, access.noteKey).message;
	const ring = rotateNoteKeyRing(oldRing, keys.generateNoteKey());
	const content = decryptJson(new Uint8Array(note.content as Buffer), oldRing).value;
	// Empty tags are none, as for the app.
	const tags = (access.tags as Buffer | null)?.length
		? decryptJson(new Uint8Array(access.tags as Buffer), oldRing).value
		: null;
	return {
		ring,
		keyGeneration: note.keyGeneration,
		updatedAt: note.updatedAt.getTime(),
		content: b64(encryptJson(content, ring)),
		tagsUpdatedAt: access.tagsUpdatedAt?.getTime() ?? null,
		tags: tags === null ? null : b64(encryptJson(tags, ring)),
		noteKeys: [owner, ...members].map((member) => ({
			userId: member.id,
			noteKey: sealFor(member, ring)
		}))
	};
}

describe('parseRotation', () => {
	const valid = {
		keyGeneration: 0,
		updatedAt: Date.now(),
		content: 'AAAA',
		tagsUpdatedAt: null,
		tags: null,
		noteKeys: [{ userId: 'u', noteKey: 'AAAA' }]
	};

	it('takes a complete rotation', () => {
		expect(parseRotation(valid)).toEqual(valid);
		expect(parseRotation({ ...valid, tagsUpdatedAt: Date.now(), tags: 'BBBB' })).not.toHaveProperty(
			'problem'
		);
	});

	it('refuses an incomplete one', () => {
		for (const change of [
			{ keyGeneration: -1 },
			{ keyGeneration: 0.5 },
			{ updatedAt: 'now' },
			{ content: '' },
			{ content: 'not base64!' },
			{ tagsUpdatedAt: 'then' },
			{ tags: 5 },
			{ noteKeys: [] },
			{ noteKeys: [{ userId: 'u' }] },
			{ noteKeys: [{ userId: 'u', noteKey: 'not base64!' }] }
		]) {
			expect(parseRotation({ ...valid, ...change }), JSON.stringify(change)).toHaveProperty(
				'problem'
			);
		}
		expect(parseRotation(null)).toHaveProperty('problem');
	});
});

describe('rotateNoteKey', () => {
	let alice: TestUser;
	let bob: TestUser;
	let note: TestNote;

	beforeEach(() => {
		alice = createUser('upgraded');
		bob = createUser('xwing');
		note = createNote(alice, {
			exposed: true,
			members: [bob],
			ownerTags: 'work',
			memberTags: 'bobs',
			sealWithX25519: true
		});
	});

	it('stores the content and tags encrypted with the new key, and the ring sealed for everyone', () => {
		const rotation = rotationOf(alice, note.id, [bob]);
		const bobsTagsBefore = storedAccess(note.id, bob.id)!.tags;

		const result = rotateNoteKey(alice.id, note.id, rotation);
		expect(result).toEqual({ status: 200, body: { keyGeneration: 1 } });

		const stored = storedNote(note.id);
		expect(stored.keyGeneration).toBe(1);
		expect(stored.keyExposed).toBe(false);
		expect(stored.changedAt).toBeGreaterThan(1);
		const content = decryptJson(new Uint8Array(stored.content as Buffer), rotation.ring);
		expect(content.keyIndex).toBe(0);
		expect(content.value).toEqual({ content: 'Hello', meta: { color: 'yellow' } });
		// The old key alone no longer decrypts it.
		expect(() => decryptJson(new Uint8Array(stored.content as Buffer), note.ring)).toThrow();

		for (const member of [alice, bob]) {
			const access = storedAccess(note.id, member.id)!;
			const opened = openFor(member, access.noteKey);
			expect(opened.kind).toBe('xwing');
			expect(opened.message).toEqual(rotation.ring);
			expect(access.changedAt).toBeGreaterThan(1);
		}
		const ownTags = decryptJson(
			new Uint8Array(storedAccess(note.id, alice.id)!.tags as Buffer),
			rotation.ring
		);
		expect(ownTags).toEqual({ value: { tags: { work: 1 } }, keyIndex: 0 });
		// Bob's tags are his: he encrypts them again himself, with the earlier key in the ring.
		const bobsTags = storedAccess(note.id, bob.id)!.tags as Buffer;
		expect(bobsTags.equals(bobsTagsBefore as Buffer)).toBe(true);
		expect(decryptJson(new Uint8Array(bobsTags), rotation.ring).keyIndex).toBe(1);

		expect(keyUpkeep(alice.id).rotate).toHaveLength(0);
	});

	it('refuses what changed meanwhile', () => {
		const rotation = rotationOf(alice, note.id, [bob]);
		const refusals: [string, Partial<Rotation>][] = [
			['an earlier key generation', { keyGeneration: 1 }],
			['another text', { updatedAt: rotation.updatedAt + 1 }],
			['other tags', { tagsUpdatedAt: rotation.tagsUpdatedAt! + 1 }],
			['no tags', { tagsUpdatedAt: null, tags: null }],
			['without Bob', { noteKeys: rotation.noteKeys.slice(0, 1) }],
			[
				'with someone who doesn’t have it',
				{
					noteKeys: [
						...rotation.noteKeys,
						{ userId: createUser('xwing').id, noteKey: rotation.noteKeys[0].noteKey }
					]
				}
			]
		];
		for (const [what, change] of refusals) {
			const result = rotateNoteKey(alice.id, note.id, { ...rotation, ...change });
			expect(result.status, what).toBe(409);
		}
		expect(storedNote(note.id).keyGeneration).toBe(0);
	});

	it('waits for everyone who has the note to upgrade', () => {
		const carol = createUser('x25519');
		const waiting = createNote(alice, { exposed: true, members: [carol] });
		const rotation = rotationOf(alice, waiting.id, []);
		rotation.noteKeys.push({ userId: carol.id, noteKey: sealFor(carol, rotation.ring) });
		const result = rotateNoteKey(alice.id, waiting.id, rotation);
		expect(result.status).toBe(409);
		expect(result.body).toHaveProperty('code', 'NOT_UPGRADED');
	});

	it('only takes the new ring sealed with X-Wing, with one key more', () => {
		const rotation = rotationOf(alice, note.id, [bob]);
		const withX25519 = {
			...rotation,
			noteKeys: [
				{ userId: alice.id, noteKey: sealFor(alice, rotation.ring, true) },
				rotation.noteKeys[1]
			]
		};
		expect(rotateNoteKey(alice.id, note.id, withX25519).status).toBe(400);

		const sameKeys = {
			...rotation,
			noteKeys: [alice, bob].map((member) => ({
				userId: member.id,
				noteKey: sealFor(member, note.ring)
			}))
		};
		expect(rotateNoteKey(alice.id, note.id, sameKeys).status).toBe(409);
		expect(storedNote(note.id).keyGeneration).toBe(0);
		// Which X-Wing key a box is sealed for can't be told without opening it, so like sharing,
		// that relies on the owner's app sealing for the keys the server gave it.
	});

	it('is only for the note’s owner, and for notes that are there', () => {
		const rotation = rotationOf(alice, note.id, [bob]);
		expect(rotateNoteKey(bob.id, note.id, rotation).status).toBe(403);
		expect(rotateNoteKey(alice.id, 'no-such-note', rotation).status).toBe(404);
		const deleted = createNote(alice, { deleted: true });
		expect(rotateNoteKey(alice.id, deleted.id, { ...rotation, keyGeneration: 0 }).status).toBe(410);
	});

	it('can rotate again, keeping earlier keys in the ring', () => {
		const first = rotationOf(alice, note.id, [bob]);
		rotateNoteKey(alice.id, note.id, first);
		const second = rotationOf(alice, note.id, [bob]);
		expect(rotateNoteKey(alice.id, note.id, second)).toEqual({
			status: 200,
			body: { keyGeneration: 2 }
		});
		const ring = openFor(bob, storedAccess(note.id, bob.id)!.noteKey).message;
		expect(ring).toHaveLength(96);
		expect(ring.subarray(64)).toEqual(note.ring);
	});

	it('refuses writes with the old key afterward, and takes them with the new one', () => {
		const rotation = rotationOf(alice, note.id, [bob]);
		rotateNoteKey(alice.id, note.id, rotation);
		db.insert(noteHistory).values({ userId: alice.id, enabledAt: 5 }).onConflictDoNothing().run();
		const later = Date.now();

		const write = (body: Record<string, unknown>) =>
			db.transaction((tx) => writeNote(tx, bob.id, note.id, body));
		// From an app from before key rotation, which can't open the rotated ring: an error it shows,
		// rather than a 409 that would have it send the same change again and again.
		const oldApp = write({
			content: b64(encryptJson({ content: 'old key' }, note.ring)),
			updatedAt: later
		});
		expect(oldApp).toMatchObject({ status: 426, code: 'KEY_GENERATION_REQUIRED' });
		const oldWrite = write({
			content: b64(encryptJson({ content: 'old key' }, note.ring)),
			updatedAt: later,
			keyGeneration: 0
		});
		expect(oldWrite.status).toBe(409);
		expect(oldWrite).toHaveProperty('note.keyGeneration', 1);
		expect(
			write({
				content: b64(encryptJson({ content: 'old key' }, note.ring)),
				updatedAt: later,
				keyGeneration: 0
			}).status
		).toBe(409);
		expect(
			write({
				content: b64(encryptJson({ content: 'new key' }, rotation.ring)),
				updatedAt: later,
				keyGeneration: 1
			}).status
		).toBe(200);

		const tags = (keyGeneration?: number) =>
			db.transaction((tx) =>
				writeTags(tx, bob.id, note.id, { tags: 'AAAA', updatedAt: later + 1, keyGeneration })
			);
		expect(tags()).toMatchObject({ status: 426, code: 'KEY_GENERATION_REQUIRED' });
		expect(tags(0).status).toBe(409);
		expect(tags(1).status).toBe(200);
		expect(storedAccess(note.id, bob.id)!.tagsKeyGeneration).toBe(1);

		const version = (keyGeneration?: number) =>
			db.transaction((tx) =>
				storeVersion(tx, alice.id, note.id, {
					content: 'AAAA',
					updatedAt: later - 5000,
					since: 5,
					keyGeneration
				})
			);
		expect(version(0)).toBe(409);
		expect(version(1)).toBe(200);
		expect(storedVersions(note.id).at(-1)!.keyGeneration).toBe(1);
	});
});

describe('rotating a note whose key ring is full', () => {
	const FULL = MAX_NOTE_KEYS - 1;
	/** The oldest key of a ring, which the next rotation drops, as a ring of its own. */
	const oldestKeyOf = (ring: Uint8Array) => ring.slice(-NOTE_KEY_BYTES);
	const accessOf = (noteId: string, userId: string) =>
		and(eq(userNotes.noteId, noteId), eq(userNotes.userId, userId));

	let alice: TestUser;
	let bob: TestUser;
	let note: TestNote;

	beforeEach(() => {
		alice = createUser('xwing');
		bob = createUser('xwing');
		note = createNote(alice, {
			generation: FULL,
			exposed: true,
			members: [bob],
			ownerTags: 'work',
			memberTags: 'bobs'
		});
	});

	it('waits while someone’s tags still need the key it would drop, until they’re encrypted again', () => {
		// Bob hasn't opened the app since the note's first key: his tags are still encrypted with it.
		db.update(userNotes)
			.set({
				tags: encryptJson({ tags: { bobs: 1 } }, oldestKeyOf(note.ring)),
				tagsKeyGeneration: 0
			})
			.where(accessOf(note.id, bob.id))
			.run();
		// Alice's own don't hold it up: the rotation encrypts them again.
		db.update(userNotes).set({ tagsKeyGeneration: 0 }).where(accessOf(note.id, alice.id)).run();

		expect(keyUpkeep(alice.id)).toMatchObject({ rotate: [], waiting: 1 });
		expect(rotateNoteKey(alice.id, note.id, rotationOf(alice, note.id, [bob]))).toMatchObject({
			status: 409,
			body: { code: 'KEY_STILL_NEEDED' }
		});
		expect(storedNote(note.id).keyGeneration).toBe(FULL);

		// Bob's app encrypts them again with the current key, on its upkeep.
		const retagged = db.transaction((tx) =>
			writeTags(tx, bob.id, note.id, {
				tags: b64(encryptJson({ tags: { bobs: 1 } }, note.ring)),
				updatedAt: Date.now(),
				keyGeneration: FULL
			})
		);
		expect(retagged.status).toBe(200);
		expect(storedAccess(note.id, bob.id)!.tagsKeyGeneration).toBe(FULL);

		expect(keyUpkeep(alice.id)).toMatchObject({ rotate: [{ noteId: note.id }], waiting: 0 });
		expect(rotateNoteKey(alice.id, note.id, rotationOf(alice, note.id, [bob])).status).toBe(200);
		expect(storedAccess(note.id, alice.id)!.tagsKeyGeneration).toBe(FULL + 1);
		// What Bob has still decrypts with the ring he gets, which no longer has the first key.
		const ring = openFor(bob, storedAccess(note.id, bob.id)!.noteKey).message;
		expect(ring).toHaveLength(MAX_NOTE_KEYS * NOTE_KEY_BYTES);
		const bobsTags = new Uint8Array(storedAccess(note.id, bob.id)!.tags as Buffer);
		expect(decryptJson(bobsTags, ring).value).toEqual({ tags: { bobs: 1 } });
	});

	it('waits for history from before to be encrypted again', () => {
		const at = new Date(note.updatedAt.getTime() - 60_000);
		addVersion(note.id, oldestKeyOf(note.ring), { at, keyGeneration: 0 });

		const upkeep = keyUpkeep(alice.id);
		expect(upkeep).toMatchObject({ rotate: [], waiting: 1, versions: [note.id] });
		expect(rotateNoteKey(alice.id, note.id, rotationOf(alice, note.id, [bob]))).toMatchObject({
			status: 409,
			body: { code: 'KEY_STILL_NEEDED' }
		});

		expect(
			reencryptVersions(alice.id, note.id, {
				keyGeneration: FULL,
				versions: [
					{ updatedAt: at.getTime(), content: b64(encryptJson({ content: 'Earlier' }, note.ring)) }
				]
			})
		).toEqual({ status: 200, body: { updated: 1 } });
		expect(rotateNoteKey(alice.id, note.id, rotationOf(alice, note.id, [bob])).status).toBe(200);
	});

	it('isn’t held up by empty tags, which are none', () => {
		db.update(userNotes)
			.set({ tags: Buffer.alloc(0), tagsKeyGeneration: 0 })
			.where(accessOf(note.id, bob.id))
			.run();
		expect(keyUpkeep(alice.id).rotate.map((item) => item.noteId)).toEqual([note.id]);
		expect(rotateNoteKey(alice.id, note.id, rotationOf(alice, note.id, [bob])).status).toBe(200);
	});

	it('isn’t held up before the ring is full', () => {
		const young = createNote(alice, { generation: FULL - 1, exposed: true, members: [bob] });
		db.update(userNotes)
			.set({ tags: encryptJson({ tags: {} }, young.ring), tagsKeyGeneration: 0 })
			.where(accessOf(young.id, bob.id))
			.run();
		expect(rotateNoteKey(alice.id, young.id, rotationOf(alice, young.id, [bob])).status).toBe(200);
	});
});

describe('rotating a note whose owner’s tags were stored empty', () => {
	it('takes the rotation as one without tags', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { exposed: true });
		const tagsUpdatedAt = new Date(note.updatedAt.getTime() + 1000);
		db.update(userNotes)
			.set({ tags: Buffer.alloc(0), tagsUpdatedAt })
			.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, alice.id)))
			.run();
		const rotation = rotationOf(alice, note.id, []);

		expect(rotateNoteKey(alice.id, note.id, { ...rotation, tags: null }).status).toBe(200);
		expect(storedAccess(note.id, alice.id)!.tags).toBeNull();
	});
});

describe('parseVersionReencryption', () => {
	it('takes versions encrypted with the current key', () => {
		const body = { keyGeneration: 1, versions: [{ updatedAt: 5, content: 'AAAA' }] };
		expect(parseVersionReencryption(body)).toEqual(body);
	});

	it('refuses what isn’t', () => {
		expect(parseVersionReencryption({ keyGeneration: 0, versions: [] })).toHaveProperty('problem');
		expect(
			parseVersionReencryption({ keyGeneration: 1, versions: [{ updatedAt: 5, content: '' }] })
		).toHaveProperty('problem');
		expect(
			parseVersionReencryption({
				keyGeneration: 1,
				versions: Array(201).fill({ updatedAt: 5, content: 'A' })
			})
		).toHaveProperty('problem');
		expect(parseVersionReencryption(null)).toHaveProperty('problem');
	});
});

describe('reencryptVersions', () => {
	it('replaces only versions from before the key was rotated', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 1 });
		const oldRing = note.ring.subarray(32);
		addVersion(note.id, oldRing, { at: new Date(1000), keyGeneration: 0, text: 'first' });
		addVersion(note.id, note.ring, { at: new Date(2000), keyGeneration: 1, text: 'second' });
		const currentBefore = storedVersions(note.id)[1].content as Buffer;

		const result = reencryptVersions(alice.id, note.id, {
			keyGeneration: 1,
			versions: [1000, 2000].map((at) => ({
				updatedAt: at,
				content: b64(encryptJson({ content: `again ${at}` }, note.ring))
			}))
		});
		expect(result).toEqual({ status: 200, body: { updated: 1 } });

		const [first, second] = storedVersions(note.id);
		expect(first.keyGeneration).toBe(1);
		expect(decryptJson(new Uint8Array(first.content as Buffer), note.ring)).toEqual({
			value: { content: 'again 1000' },
			keyIndex: 0
		});
		expect((second.content as Buffer).equals(currentBefore)).toBe(true);
		expect(keyUpkeep(alice.id).versions).toEqual([]);
	});

	it('refuses versions for a key that changed meanwhile, and anyone but the owner', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const note = createNote(alice, { generation: 2, members: [bob] });
		addVersion(note.id, note.ring, { at: new Date(1000), keyGeneration: 0 });
		const versions = [{ updatedAt: 1000, content: 'AAAA' }];
		expect(reencryptVersions(alice.id, note.id, { keyGeneration: 1, versions }).status).toBe(409);
		expect(reencryptVersions(bob.id, note.id, { keyGeneration: 2, versions }).status).toBe(403);
		expect(reencryptVersions(alice.id, 'nothing', { keyGeneration: 2, versions }).status).toBe(404);
		expect(storedVersions(note.id)[0].keyGeneration).toBe(0);
	});
});

describe('X-Wing sealed note keys as stored', () => {
	it('start with the version byte, so they can be told apart', () => {
		const alice = createUser('xwing');
		const note = createNote(alice);
		expect(unb64(storedAccess(note.id, alice.id)!.noteKey)[0]).toBe(XWING);
	});
});
