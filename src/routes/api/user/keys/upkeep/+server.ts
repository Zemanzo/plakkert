import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { keyUpkeep } from '#lib/server/keys.js';

/**
 * What the user's app still has to do to keep their notes safe from quantum computers: note keys
 * to seal again, note keys to rotate, and history to encrypt again. See `keyUpkeep`.
 */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	return Response.json(keyUpkeep(locals.user.id));
};
