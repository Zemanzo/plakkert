import type { RequestHandler } from './$types';
import {
	parseRecoveryReset,
	recoveryAttemptAllowed,
	resetWithRecoveryKey
} from '#lib/server/recovery.js';

/**
 * Sets a new password with the recovery key, along with the private key encrypted with it, and
 * replaces the recovery key with a new one. Every session ends. See `resetWithRecoveryKey`.
 */
export const POST: RequestHandler = async ({ request }) => {
	const reset = parseRecoveryReset(await request.json().catch(() => null));
	if ('problem' in reset) return Response.json({ message: reset.problem }, { status: 400 });
	if (!recoveryAttemptAllowed(reset.username)) {
		return Response.json(
			{ message: 'Too many attempts, try again later', code: 'TOO_MANY_ATTEMPTS' },
			{ status: 429 }
		);
	}

	const result = await resetWithRecoveryKey(reset);
	return result.status === 200
		? new Response(null, { status: 204 })
		: Response.json(result.body, { status: result.status });
};
