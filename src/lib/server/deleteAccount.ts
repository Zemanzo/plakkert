import { and, eq } from 'drizzle-orm';
import { forgetTransfers } from './backupTransfers';
import { db } from './db/index';
import { account, user, verification } from './db/schema';
import { checkAuthKey, isAuthKey, isObject, type Refusal } from './password';

/** Checks a request body, returning the current password's auth key, or what's wrong with it. */
export function parseAccountDeletion(
	body: unknown
): { currentAuthKey: string } | { problem: string } {
	if (!isObject(body)) return { problem: 'Expected an object' };
	const { currentAuthKey } = body;
	if (!isAuthKey(currentAuthKey)) return { problem: 'currentAuthKey is required' };
	return { currentAuthKey };
}

/**
 * Deletes the user's account and everything of theirs, for good, if `currentAuthKey` is right: a
 * session alone isn't enough.
 *
 * Everything that belongs to a user refers to their row, and goes along with it: their sessions,
 * recovery key, settings and MCP grants, and their notes, with their history. Their notes also
 * go for the people they shared them with, as when they delete a note forever. Those people's
 * apps remove them on their next sync, as the server no longer lists them. Notes others shared
 * with the user stay, with what the user wrote in them; only the user's access and tags go.
 */
export async function deleteAccount(
	userId: string,
	currentAuthKey: string
): Promise<{ status: 200 } | Refusal> {
	const checked = await checkAuthKey(userId, currentAuthKey);
	if (!('credential' in checked)) return checked;
	const { credential } = checked;

	const deleted = db.transaction((tx) => {
		// Only if the password is still the one that was checked, in case it changed meanwhile.
		const current = tx
			.select({ id: account.id })
			.from(account)
			.where(and(eq(account.id, credential.id), eq(account.password, credential.password)))
			.get();
		if (!current) return false;
		tx.delete(user).where(eq(user.id, userId)).run();
		// Logins waiting for a two-factor code: Better Auth keeps the user's id as their value, which
		// doesn't refer to the user's row.
		tx.delete(verification).where(eq(verification.value, userId)).run();
		return true;
	});
	if (!deleted) {
		return {
			status: 409,
			body: { message: 'The password was changed meanwhile', code: 'PASSWORD_CHANGED' }
		};
	}
	forgetTransfers(userId);
	return { status: 200 };
}
