import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { BACKUP_FILES, BACKUP_VERSION } from '#lib/backup.js';
import { rotateNoteKeyRing } from '#lib/keys.js';
import {
	addVersion,
	b64,
	createNote,
	createUser,
	db,
	decryptJson,
	encryptJson,
	keys,
	openFor,
	sealFor,
	storedAccess,
	storedNote,
	storedVersions,
	type TestUser
} from './testing/fixtures';
import { exportBackup, parseBackup, restoreBackup, type Backup } from './backup';
import { keyUpkeep } from './keys';
import { noteHistory, notes, user, userNotes } from './db/schema';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

function backupOf(owner: TestUser): Backup {
	const parsed = parseBackup(exportBackup(owner.id, 'https://notes.example.com'));
	if ('problem' in parsed) throw new Error(parsed.problem);
	return parsed;
}

/** The files of a backup, to change, as an older app might have made them. */
function filesOf(owner: TestUser) {
	const files = unzipSync(exportBackup(owner.id, null));
	return Object.fromEntries(
		Object.entries(files).map(([name, data]) => [name, JSON.parse(strFromU8(data))])
	) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const zipFiles = (files: Record<string, unknown>) =>
	zipSync(
		Object.fromEntries(
			Object.entries(files).map(([name, value]) => [name, strToU8(JSON.stringify(value))])
		)
	);

/** Takes the account's notes away, as if they were lost. */
function loseNotes(owner: TestUser) {
	db.delete(notes).where(eq(notes.owner, owner.id)).run();
}

const contentOf = (noteId: string, ring: Uint8Array) =>
	decryptJson(new Uint8Array(storedNote(noteId).content as Buffer), ring);

describe('backups', () => {
	it('say which key generation everything is encrypted with, and the account’s X25519 key', () => {
		const alice = createUser('upgraded');
		const note = createNote(alice, { generation: 2, exposed: true });
		db.insert(noteHistory).values({ userId: alice.id, enabledAt: 1 }).run();
		addVersion(note.id, note.ring, { at: new Date(1000), keyGeneration: 1 });

		const backup = backupOf(alice);
		expect(backup.manifest.version).toBe(BACKUP_VERSION);
		expect(backup.manifest.user.legacyPublicKey).toBe(b64(alice.legacyPublicKey!));
		expect(backup.notes[0]).toMatchObject({ keyGeneration: 2, keyExposed: true });
		expect(backup.noteVersions[0]).toMatchObject({ keyGeneration: 1 });
	});

	it('from before X-Wing are still read: their keys were all sealed with X25519', () => {
		const alice = createUser('x25519');
		createNote(alice, { text: 'From 2025' });
		const files = filesOf(alice);
		files[BACKUP_FILES.manifest].version = 1;
		delete files[BACKUP_FILES.manifest].user.legacyPublicKey;
		for (const note of files[BACKUP_FILES.notes]) {
			delete note.keyGeneration;
			delete note.keyExposed;
		}
		const parsed = parseBackup(zipFiles(files));
		if ('problem' in parsed) throw new Error(parsed.problem);
		expect(parsed.manifest.user.legacyPublicKey).toBeNull();
		expect(parsed.notes[0]).toMatchObject({ keyGeneration: 0, keyExposed: true });
	});

	it('from a newer app aren’t read', () => {
		const alice = createUser('xwing');
		const files = filesOf(alice);
		files[BACKUP_FILES.manifest].version = BACKUP_VERSION + 1;
		expect(parseBackup(zipFiles(files))).toEqual({
			problem: 'This backup was made by a newer version of Plakkert.'
		});
	});
});

describe('restoring a backup', () => {
	it('of an account from before X-Wing into the same account, upgraded since', () => {
		const alice = createUser('x25519');
		const note = createNote(alice, { text: 'Before X-Wing' });
		const backup = backupOf(alice);
		loseNotes(alice);
		// Alice logs in with the current app, which upgrades her account.
		const upgraded = keys.upgradeKeyPair(alice.privateKey);
		db.update(user)
			.set({ publicKey: b64(upgraded.publicKey), legacyPublicKey: b64(alice.publicKey) })
			.where(eq(user.id, alice.id))
			.run();

		const result = restoreBackup(alice.id, backup);
		expect(result).toMatchObject({ status: 200, summary: { restored: 1 } });
		expect(storedNote(note.id)).toMatchObject({ keyGeneration: 0, keyExposed: true });
		const ring = keys.open(
			Buffer.from(storedAccess(note.id, alice.id)!.noteKey, 'base64'),
			upgraded.privateKey
		);
		expect(ring.kind).toBe('x25519');
		expect(contentOf(note.id, ring.message).value).toMatchObject({ content: 'Before X-Wing' });
		// Her app seals it again, then rotates it.
		const upkeep = keyUpkeep(alice.id);
		expect(upkeep.reseal.map((item) => item.noteId)).toEqual([note.id]);
		expect(upkeep.rotate.map((item) => item.noteId)).toEqual([note.id]);
	});

	it('of another account is refused', () => {
		const alice = createUser('xwing');
		createNote(alice);
		const backup = backupOf(alice);
		const bob = createUser('upgraded');
		expect(restoreBackup(bob.id, backup)).toMatchObject({ status: 409, code: 'OTHER_KEYS' });
	});

	it('brings back a missing note with the key generation it had', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 1, text: 'Rotated once' });
		const backup = backupOf(alice);
		loseNotes(alice);

		expect(restoreBackup(alice.id, backup)).toMatchObject({
			status: 200,
			summary: { restored: 1 }
		});
		expect(storedNote(note.id)).toMatchObject({ keyGeneration: 1, keyExposed: false });
		const ring = openFor(alice, storedAccess(note.id, alice.id)!.noteKey).message;
		expect(ring).toEqual(note.ring);
	});

	it('brings back a deleted note whose key was rotated since, keeping its current key', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const note = createNote(alice, { members: [bob], text: 'Old text' });
		const backup = backupOf(alice);
		// Rotated since, then deleted.
		const rotated = rotateNoteKeyRing(note.ring, keys.generateNoteKey());
		db.update(notes)
			.set({ keyGeneration: 1, content: null, deletedAt: new Date() })
			.where(eq(notes.id, note.id))
			.run();
		for (const member of [alice, bob]) {
			db.update(userNotes)
				.set({ noteKey: sealFor(member, rotated) })
				.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, member.id)))
				.run();
		}

		expect(restoreBackup(alice.id, backup)).toMatchObject({
			status: 200,
			summary: { restored: 1 }
		});
		const stored = storedNote(note.id);
		expect(stored).toMatchObject({ deletedAt: null, keyGeneration: 1, keyExposed: true });
		// Its current ring still has the backup's key, to decrypt the backup's text with.
		const ring = openFor(alice, storedAccess(note.id, alice.id)!.noteKey).message;
		expect(ring).toEqual(rotated);
		expect(contentOf(note.id, ring)).toEqual({
			value: { content: 'Old text', meta: { color: 'yellow' } },
			keyIndex: 1
		});
		// Bob kept his access, with the current ring: the backup's older one isn't shared again.
		expect(openFor(bob, storedAccess(note.id, bob.id)!.noteKey).message).toEqual(rotated);
	});

	it('brings back a deleted note with the backup’s key when it’s later than the stored one', () => {
		const alice = createUser('xwing');
		const bob = createUser('xwing');
		const carol = createUser('xwing');
		const note = createNote(alice, { members: [bob, carol], generation: 1, text: 'Newer key' });
		const backup = backupOf(alice);
		// The server's copy is older: it has the note at its first key generation, deleted, and
		// Carol no longer has it.
		const older = note.ring.subarray(32);
		db.update(notes)
			.set({ keyGeneration: 0, content: null, deletedAt: new Date() })
			.where(eq(notes.id, note.id))
			.run();
		db.delete(userNotes)
			.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, carol.id)))
			.run();
		for (const member of [alice, bob]) {
			db.update(userNotes)
				.set({ noteKey: sealFor(member, older) })
				.where(and(eq(userNotes.noteId, note.id), eq(userNotes.userId, member.id)))
				.run();
		}

		const result = restoreBackup(alice.id, backup);
		expect(result).toMatchObject({ status: 200, summary: { restored: 1, shares: 2 } });
		expect(storedNote(note.id)).toMatchObject({ keyGeneration: 1, deletedAt: null });
		for (const member of [alice, bob, carol]) {
			expect(openFor(member, storedAccess(note.id, member.id)!.noteKey).message).toEqual(note.ring);
		}
		expect(contentOf(note.id, note.ring).keyIndex).toBe(0);
	});

	it('updates a note to the backup’s newer text, encrypted with an earlier key, to rotate again', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { text: 'Backed up' });
		db.update(notes)
			.set({ updatedAt: new Date(Date.now() + 1000) })
			.where(eq(notes.id, note.id))
			.run();
		const backup = backupOf(alice);
		// Since, its key was rotated, and the text changed to something older (by its clock).
		const rotated = rotateNoteKeyRing(note.ring, keys.generateNoteKey());
		db.update(notes)
			.set({
				keyGeneration: 1,
				keyExposed: false,
				content: encryptJson({ content: 'Rotated', meta: {} }, rotated),
				updatedAt: new Date(Date.now() - 100_000)
			})
			.where(eq(notes.id, note.id))
			.run();
		db.update(userNotes)
			.set({ noteKey: sealFor(alice, rotated) })
			.where(eq(userNotes.noteId, note.id))
			.run();

		expect(restoreBackup(alice.id, backup)).toMatchObject({ status: 200, summary: { updated: 1 } });
		expect(storedNote(note.id)).toMatchObject({ keyGeneration: 1, keyExposed: true });
		expect(contentOf(note.id, rotated)).toMatchObject({ keyIndex: 1 });
		expect(keyUpkeep(alice.id).rotate.map((item) => item.noteId)).toEqual([note.id]);
	});

	it('leaves a note alone that the backup has a later key of than the server', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 1, text: 'Later key' });
		db.update(notes)
			.set({ updatedAt: new Date(Date.now() + 1000) })
			.where(eq(notes.id, note.id))
			.run();
		const backup = backupOf(alice);
		const older = note.ring.subarray(32);
		const olderContent = encryptJson({ content: 'Older key' }, older);
		db.update(notes)
			.set({ keyGeneration: 0, content: olderContent, updatedAt: new Date(1000) })
			.where(eq(notes.id, note.id))
			.run();
		db.update(userNotes)
			.set({ noteKey: sealFor(alice, older) })
			.where(eq(userNotes.noteId, note.id))
			.run();

		expect(restoreBackup(alice.id, backup)).toMatchObject({ status: 200, summary: { updated: 0 } });
		expect((storedNote(note.id).content as Buffer).equals(olderContent)).toBe(true);
	});

	it('shares again with people who have the key they had, also the X25519 one they upgraded from', () => {
		const alice = createUser('x25519');
		const bob = createUser('x25519');
		const note = createNote(alice, { members: [bob] });
		const backup = backupOf(alice);
		loseNotes(alice);
		// Both upgraded since.
		for (const member of [alice, bob]) {
			const upgraded = keys.upgradeKeyPair(member.privateKey);
			db.update(user)
				.set({ publicKey: b64(upgraded.publicKey), legacyPublicKey: b64(member.publicKey) })
				.where(eq(user.id, member.id))
				.run();
		}

		expect(restoreBackup(alice.id, backup)).toMatchObject({ status: 200, summary: { shares: 1 } });
		expect(storedAccess(note.id, bob.id)).toBeDefined();
		expect(storedNote(note.id).keyExposed).toBe(true);
	});

	it('keeps the key generation of history, and leaves out what the key ring can’t decrypt', () => {
		const alice = createUser('xwing');
		const note = createNote(alice, { generation: 1 });
		db.insert(noteHistory).values({ userId: alice.id, enabledAt: 1 }).run();
		// Recent, so they aren't thinned out.
		const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
		addVersion(note.id, note.ring.subarray(32), { at: minutesAgo(3), keyGeneration: 0 });
		addVersion(note.id, note.ring, { at: minutesAgo(2), keyGeneration: 1 });
		const files = filesOf(alice);
		// One from a later key than the note has, which can't be: left out.
		files[BACKUP_FILES.noteVersions].push({
			...files[BACKUP_FILES.noteVersions][1],
			updatedAt: minutesAgo(1).getTime(),
			keyGeneration: 5
		});
		const backup = parseBackup(zipFiles(files));
		if ('problem' in backup) throw new Error(backup.problem);
		loseNotes(alice);

		expect(restoreBackup(alice.id, backup)).toMatchObject({
			status: 200,
			summary: { versions: 2 }
		});
		expect(storedVersions(note.id).map((version) => version.keyGeneration)).toEqual([0, 1]);
		expect(keyUpkeep(alice.id).versions).toEqual([note.id]);
	});

	it('skips notes whose key the account can’t open', () => {
		const alice = createUser('xwing');
		const note = createNote(alice);
		const files = filesOf(alice);
		// Sealed with X25519, which an account made with X-Wing never had.
		files[BACKUP_FILES.userNotes][0].noteKey = sealFor(createUser('x25519'), note.ring);
		const backup = parseBackup(zipFiles(files));
		if ('problem' in backup) throw new Error(backup.problem);
		loseNotes(alice);
		expect(restoreBackup(alice.id, backup)).toMatchObject({
			status: 200,
			summary: { restored: 0 }
		});
	});
});
