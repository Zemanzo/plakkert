import type { RequestHandler } from './$types';
import { openRecovery, parseRecoveryProof, recoveryAttemptAllowed } from '#lib/server/recovery.js';

/**
 * The first step of setting a new password with a recovery key, for users who aren't logged in:
 * gives the private key as encrypted with the recovery key, if it's the right one, so the browser
 * can decrypt it and encrypt it with the new password. See `/api/recovery/reset`.
 */
export const POST: RequestHandler = async ({ request }) => {
	const proof = parseRecoveryProof(await request.json().catch(() => null));
	if ('problem' in proof) return Response.json({ message: proof.problem }, { status: 400 });
	if (!recoveryAttemptAllowed(proof.username)) {
		return Response.json(
			{ message: 'Too many attempts, try again later', code: 'TOO_MANY_ATTEMPTS' },
			{ status: 429 }
		);
	}

	const result = openRecovery(proof);
	return Response.json(result.body, { status: result.status });
};
