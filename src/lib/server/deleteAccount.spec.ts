import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { startUpload, takeUpload } from './backupTransfers';
import { account, noteHistory, user, userSettings, verification } from './db/schema';
import { deleteAccount, parseAccountDeletion } from './deleteAccount';
import { selectUserNoteIds, writeNote } from './notes';
import {
	addGrant,
	addRecoveryKey,
	addSession,
	addVersion,
	createNote,
	createUser,
	db,
	encryptJson,
	grantsOf,
	hashOf,
	recoveryKeyOf,
	sealFor,
	sessionsOf,
	storedAccess,
	storedNote,
	storedVersions
} from './testing/fixtures';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));
vi.mock('./auth', async () => (await import('./testing/fixtures')).mockAuth());

const userExists = (id: string) => !!db.select().from(user).where(eq(user.id, id)).get();

describe('parseAccountDeletion', () => {
	it('needs the current password’s auth key, unlike a session alone', () => {
		expect(parseAccountDeletion({ currentAuthKey: 'key', userId: 'other' })).toEqual({
			currentAuthKey: 'key'
		});
		expect(parseAccountDeletion({})).toHaveProperty('problem');
		expect(parseAccountDeletion({ currentAuthKey: '' })).toHaveProperty('problem');
		expect(parseAccountDeletion(null)).toHaveProperty('problem');
	});
});

describe('deleteAccount', () => {
	it('deletes nothing when the password is wrong', async () => {
		const alice = createUser();
		const note = createNote(alice);
		addSession(alice);
		expect(await deleteAccount(alice.id, 'not the auth key')).toMatchObject({
			status: 403,
			body: { code: 'INVALID_PASSWORD' }
		});
		expect(userExists(alice.id)).toBe(true);
		expect(storedNote(note.id)).toBeDefined();
		expect(sessionsOf(alice.id)).toHaveLength(1);
	});

	it('deletes nothing when the password changes while it’s checked', async () => {
		const alice = createUser();
		const deletion = deleteAccount(alice.id, alice.authKey);
		db.update(account)
			.set({ password: hashOf('new') })
			.where(eq(account.userId, alice.id))
			.run();
		expect(await deletion).toMatchObject({ status: 409, body: { code: 'PASSWORD_CHANGED' } });
		expect(userExists(alice.id)).toBe(true);
	});

	it('deletes everything of the user’s', async () => {
		const alice = createUser();
		const note = createNote(alice, { ownerTags: 'mine' });
		const trashed = createNote(alice, { deleted: true });
		addVersion(note.id, note.ring, { at: new Date(1000) });
		addSession(alice);
		addRecoveryKey(alice);
		addGrant(alice);
		db.insert(noteHistory).values({ userId: alice.id, enabledAt: 1 }).run();
		db.insert(userSettings)
			.values({ userId: alice.id, content: Buffer.from('x'), updatedAt: new Date() })
			.run();
		db.insert(verification)
			.values({ id: alice.id, identifier: '2fa-x', value: alice.id, expiresAt: new Date() })
			.run();
		const upload = startUpload(alice.id);

		expect(await deleteAccount(alice.id, alice.authKey)).toEqual({ status: 200 });

		expect(userExists(alice.id)).toBe(false);
		expect(storedNote(note.id)).toBeUndefined();
		expect(storedNote(trashed.id)).toBeUndefined();
		expect(storedVersions(note.id)).toEqual([]);
		expect(selectUserNoteIds(alice.id)).toEqual([]);
		expect(sessionsOf(alice.id)).toEqual([]);
		expect(recoveryKeyOf(alice.id)).toBeUndefined();
		expect(grantsOf(alice.id)).toEqual([]);
		expect(takeUpload(upload, alice.id)).toBeNull();
		for (const table of [account, noteHistory, userSettings]) {
			expect(db.select().from(table).where(eq(table.userId, alice.id)).all()).toEqual([]);
		}
		expect(db.select().from(verification).where(eq(verification.value, alice.id)).all()).toEqual(
			[]
		);
	});

	it('deletes the user’s notes for everyone, and leaves the notes others shared with them', async () => {
		const alice = createUser();
		const bob = createUser();
		const fromAlice = createNote(alice, { members: [bob], memberTags: 'from alice' });
		const fromBob = createNote(bob, { members: [alice], ownerTags: 'mine', memberTags: 'bob’s' });
		const before = storedNote(fromBob.id);

		await deleteAccount(alice.id, alice.authKey);

		expect(selectUserNoteIds(bob.id)).toEqual([fromBob.id]);
		expect(storedNote(fromAlice.id)).toBeUndefined();
		expect(storedNote(fromBob.id)).toEqual(before);
		expect(storedAccess(fromBob.id, bob.id)?.tags).toBeTruthy();
		expect(storedAccess(fromBob.id, alice.id)).toBeUndefined();
	});

	it('doesn’t let a late edit bring a shared note back', async () => {
		const alice = createUser();
		const bob = createUser();
		const note = createNote(alice, { members: [bob] });
		await deleteAccount(alice.id, alice.authKey);

		const edit = {
			content: encryptJson({ content: 'Late' }, note.ring).toString('base64'),
			createdAt: Date.now(),
			updatedAt: Date.now(),
			keyGeneration: 0
		};
		expect(db.transaction((tx) => writeNote(tx, bob.id, note.id, edit)).status).toBe(404);
		expect(storedNote(note.id)).toBeUndefined();
		// A new note of their own does come with its key.
		const own = { ...edit, noteKey: sealFor(bob, note.ring) };
		expect(db.transaction((tx) => writeNote(tx, bob.id, 'bobs-own', own)).status).toBe(200);
	});
});
