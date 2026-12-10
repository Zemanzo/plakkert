import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseRotation, rotateNoteKey } from '#lib/server/keys.js';

/** Rotates the note's key, by its owner. See `rotateNoteKey`. */
export const POST: RequestHandler = async ({ locals, params, request }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const rotation = parseRotation(await request.json().catch(() => null));
	if ('problem' in rotation) return Response.json({ message: rotation.problem }, { status: 400 });
	const result = rotateNoteKey(locals.user.id, params.id, rotation);
	return Response.json(result.body, { status: result.status });
};
