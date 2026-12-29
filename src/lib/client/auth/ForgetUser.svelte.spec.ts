import { describe, expect, it, vi } from 'vitest';
import { db } from '../Database';
import { defaultPreferences } from '../settings/Preferences';
import { forgetUser } from './ForgetUser';

// Only SvelteKit provides this, and the database is named after it.
vi.mock('$app/env/public', () => ({ PUBLIC_APP_NAME: 'plakkert-test-forget' }));

const bytes = new Uint8Array([1, 2, 3]);

async function addUser() {
	const id = crypto.randomUUID();
	await db.users.add({
		id,
		username: id,
		email: '',
		publicKey: '',
		privateKey: bytes,
		salt: bytes,
		nonce: bytes,
		preferences: defaultPreferences
	});
	await db.syncState.add({ userId: id, cursor: 1 });
	await db.syncedSettings.add({ userId: id, content: bytes, updatedAt: new Date(), dirty: 1 });
	return id;
}

/** A note with a version in the history of everyone who has it on this device. */
async function addNote(ownerId: string, userIds: string[], deletedAt?: Date) {
	const id = crypto.randomUUID();
	const at = new Date();
	await db.notes.add({ id, ownerId, data: bytes, createdAt: at, updatedAt: at, deletedAt });
	for (const userId of userIds) {
		await db.noteKeys.add({ id: crypto.randomUUID(), noteId: id, userId, encryptedKey: bytes });
		await db.noteVersions.add({
			userId,
			noteId: id,
			updatedAt: at,
			data: bytes,
			since: 1,
			unsent: 0
		});
	}
	return id;
}

const keysOf = (noteId: string) => db.noteKeys.where({ noteId }).count();
const versionsOf = (noteId: string) => db.noteVersions.where({ noteId }).count();

describe('forgetUser', () => {
	it('removes the user and their notes, and leaves what others on this device have', async () => {
		const alice = await addUser();
		const bob = await addUser();
		const elsewhere = crypto.randomUUID();

		const gone = [
			await addNote(alice, [alice]),
			await addNote(alice, [], new Date()), // deleted, but not synced yet
			await addNote(alice, [alice, bob]),
			await addNote(elsewhere, [alice])
		];
		const shared = await addNote(elsewhere, [alice, bob]);
		const bobs = await addNote(bob, [bob]);

		await forgetUser(alice);

		for (const id of gone) {
			expect(await db.notes.get(id)).toBeUndefined();
			expect(await keysOf(id)).toBe(0);
			expect(await versionsOf(id)).toBe(0);
		}
		for (const id of [shared, bobs]) {
			expect(await db.notes.get(id)).toBeDefined();
			expect(await keysOf(id)).toBe(1);
			expect(await versionsOf(id)).toBe(1);
		}
		for (const table of [db.users, db.syncState, db.syncedSettings]) {
			expect(await table.get(alice)).toBeUndefined();
			expect(await table.get(bob)).toBeDefined();
		}
	});
});
