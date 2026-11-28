import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { rateLimiter } from '#lib/server/mcp/rateLimit.js';
import { parseRecoverySetup, recoveryKeyCreatedAt, setRecoveryKey } from '#lib/server/recovery.js';

/** Per user, like changing the password, as it also checks the current password. */
const allowed = rateLimiter(10, 60 * 60 * 1000);

/** When the user set up their recovery key, in milliseconds since the epoch, or null. */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	return Response.json({ createdAt: recoveryKeyCreatedAt(locals.user.id)?.getTime() ?? null });
};

/** Sets up a recovery key, or replaces the one the user had. Needs the current password. */
export const PUT: RequestHandler = async ({ locals, request }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	if (!allowed(locals.user.id)) {
		return Response.json(
			{ message: 'Too many attempts, try again later', code: 'TOO_MANY_ATTEMPTS' },
			{ status: 429 }
		);
	}
	const setup = parseRecoverySetup(await request.json().catch(() => null));
	if ('problem' in setup) return Response.json({ message: setup.problem }, { status: 400 });

	const result = await setRecoveryKey(locals.user.id, setup);
	return result.status === 200
		? new Response(null, { status: 204 })
		: Response.json(result.body, { status: result.status });
};
