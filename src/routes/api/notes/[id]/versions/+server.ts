import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listVersions } from '#lib/server/history.js';
import { parseVersionReencryption, reencryptVersions } from '#lib/server/keys.js';

/**
 * The earlier versions of a note that the user may see, encrypted with the note key, and since
 * when its owner keeps its history (null, without versions, when they don't). See `listVersions`.
 */
export const GET: RequestHandler = async ({ locals, params }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const result = listVersions(locals.user.id, params.id);
	if (!result) throw error(404, 'Not found');
	return Response.json(result);
};

/**
 * Replaces versions of the note's history with the same, encrypted with the note's current key,
 * by its owner, after its key was rotated. See `reencryptVersions`.
 */
export const PUT: RequestHandler = async ({ locals, params, request }) => {
	if (!locals.user) throw error(401, 'Unauthorized');
	const reencryption = parseVersionReencryption(await request.json().catch(() => null));
	if ('problem' in reencryption) {
		return Response.json({ message: reencryption.problem }, { status: 400 });
	}
	const result = reencryptVersions(locals.user.id, params.id, reencryption);
	return Response.json(result.body, { status: result.status });
};
