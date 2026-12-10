import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseReseals, resealNoteKeys } from '#lib/server/keys.js';

/** Replaces note keys of the user that were sealed with X25519 with ones sealed with X-Wing. */
export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const reseals = parseReseals(await request.json().catch(() => null));
	if ('problem' in reseals) return Response.json({ message: reseals.problem }, { status: 400 });
	return Response.json({ resealed: resealNoteKeys(locals.user.id, reseals) });
};
