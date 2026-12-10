import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { rateLimiter } from '#lib/server/mcp/rateLimit.js';
import { parseAccountKeyUpgrade, upgradeAccountKeys } from '#lib/server/keyUpgrade.js';

/** Per user, like changing the password, as it also checks the current password. */
const allowed = rateLimiter(10, 60 * 60 * 1000);

/**
 * Upgrades an account from before X-Wing to its new X-Wing key pair, along with its private key
 * encrypted with the password, and with a new recovery key. Needs the current password. See
 * `upgradeAccountKeys`.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user || !locals.session) throw error(401, 'Unauthorized');
	if (!allowed(locals.user.id)) {
		return Response.json(
			{ message: 'Too many attempts, try again later', code: 'TOO_MANY_ATTEMPTS' },
			{ status: 429 }
		);
	}
	const upgrade = parseAccountKeyUpgrade(await request.json().catch(() => null));
	if ('problem' in upgrade) return Response.json({ message: upgrade.problem }, { status: 400 });

	const result = await upgradeAccountKeys(locals.user.id, locals.session.id, upgrade);
	return Response.json(result.body, { status: result.status });
};
