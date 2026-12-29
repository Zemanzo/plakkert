import { db } from '../Database';
import { forgetHistory, forgetUserHistory } from '../history/LocalHistory';

/**
 * Removes everything of a user from this device's database, once their account is deleted. Their
 * own notes go for everyone who uses this device, as they're gone from the server too. Notes that
 * others shared with them only stay if someone else on this device has them.
 */
export async function forgetUser(userId: string) {
	const tables = [
		db.users,
		db.notes,
		db.noteKeys,
		db.noteVersions,
		db.syncState,
		db.syncedSettings
	];
	await db.transaction('rw', tables, async () => {
		const ownIds = (await db.notes.where({ ownerId: userId }).primaryKeys()) as string[];
		const sharedIds = (await db.noteKeys.where({ userId }).toArray()).map(({ noteId }) => noteId);

		await db.noteKeys.where({ userId }).delete();
		await forgetUserHistory(userId);

		const goneIds = new Set(ownIds);
		for (const noteId of sharedIds) {
			if ((await db.noteKeys.where({ noteId }).count()) === 0) goneIds.add(noteId);
		}
		await db.noteKeys
			.where('noteId')
			.anyOf([...goneIds])
			.delete();
		await forgetHistory([...goneIds]);
		await db.notes.bulkDelete([...goneIds]);

		await db.syncState.delete(userId);
		await db.syncedSettings.delete(userId);
		await db.users.delete(userId);
	});
}
