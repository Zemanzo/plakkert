import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deleteAccount, parseAccountDeletion } from '#lib/server/deleteAccount.js';
import { rateLimiter } from '#lib/server/mcp/rateLimit.js';

/** Per user, like changing the password, as it also checks the current password. */
const allowed = rateLimiter(10, 60 * 60 * 1000);

/**
 * Deletes the user's account, with everything of theirs. Needs the current password. A POST, as
 * some proxies drop the body of a DELETE. See `deleteAccount`.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	if (!allowed(locals.user.id)) {
		return Response.json(
			{ message: 'Too many attempts, try again later', code: 'TOO_MANY_ATTEMPTS' },
			{ status: 429 }
		);
	}
	const deletion = parseAccountDeletion(await request.json().catch(() => null));
	if ('problem' in deletion) return Response.json({ message: deletion.problem }, { status: 400 });

	const result = await deleteAccount(locals.user.id, deletion.currentAuthKey);
	return result.status === 200
		? new Response(null, { status: 204 })
		: Response.json(result.body, { status: result.status });
};
