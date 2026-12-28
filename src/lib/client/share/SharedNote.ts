import { TAKE_SHARED, type SharedContent, type TakeSharedMessage } from '#lib/shareTarget.js';
import { getLastUsername, getUnlockedSession } from '../auth/Session';
import { decodeKey } from '../cryptography/PrivateKey';
import { db } from '../Database';
import { noteHtml } from '../import/NoteHtml';
import { createNote } from '../note/NotesCRUD';

/** The service worker answers right away, if it still has what was shared. */
const TAKE_TIMEOUT_MS = 5000;

/**
 * Takes what was shared from the service worker, which forgets it.
 *
 * @returns null if it doesn't have it (anymore), e.g. after reloading the page.
 */
export function takeSharedContent(id: string) {
	const worker = navigator.serviceWorker?.controller;
	if (!worker) return Promise.resolve(null);
	return new Promise<SharedContent | null>((resolve) => {
		const { port1, port2 } = new MessageChannel();
		const finish = (content: SharedContent | null) => {
			clearTimeout(timeout);
			port1.close();
			resolve(content);
		};
		const timeout = setTimeout(() => finish(null), TAKE_TIMEOUT_MS);
		port1.onmessage = ({ data }: MessageEvent<SharedContent | null>) => finish(data);
		worker.postMessage({ type: TAKE_SHARED, id } satisfies TakeSharedMessage, [port2]);
	});
}

/** The content of a note with what was shared, or null if that's nothing. */
export function sharedNoteContent(shared: SharedContent) {
	const title = shared.title.trim();
	let text = shared.text.trim();
	const url = shared.url.trim();
	// On Android, links usually come as the text, or at the end of it.
	if (url && !text.includes(url)) text = text ? `${text}\n${url}` : url;
	if (!title && !text) return null;
	// Some apps give the same as title and text.
	return noteHtml({ title: title === text ? '' : title, text, links: true });
}

/**
 * The user that shared content is saved for: whoever is logged in, or while the app is locked, the
 * last one who was. Their public key is on this device, and encrypting a note takes nothing else.
 */
function receivingUser() {
	const session = getUnlockedSession();
	return session
		? db.users.get(session.userId)
		: db.users.where('username').equals(getLastUsername()).first();
}

/**
 * Saves what was shared as a new note, encrypted, also while the app is locked. It's synced once
 * the user is logged in.
 *
 * @returns The username of the user it was saved for, or null if there's none on this device yet.
 */
export async function saveSharedNote(content: string) {
	const user = await receivingUser();
	if (!user) return null;
	await createNote({ id: user.id, publicKeyUint8: decodeKey(user.publicKey) }, undefined, content);
	return user.username;
}
