import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLastUsername, storeUnlockedSession } from '../auth/Session';
import { encodeKey } from '../cryptography/PrivateKey';
import { db, type User } from '../Database';
import { decryptNoteData, decryptNoteKey, generateUserKeys } from '../serialization/Serialize';
import { saveSharedNote, sharedNoteContent } from './SharedNote';

// Only SvelteKit provides this, and the database is named after it.
vi.mock('$app/env/public', () => ({ PUBLIC_APP_NAME: 'plakkert-test-share' }));

describe('sharedNoteContent', () => {
	const shared = (fields: { title?: string; text?: string; url?: string }) =>
		sharedNoteContent({ title: '', text: '', url: '', ...fields });

	it('has the title as a heading, and links that can be opened', () => {
		expect(shared({ title: 'A page', text: 'https://example.com/?a=1&b=2' })).toBe(
			'<h1>A page</h1><p><a href="https://example.com/?a=1&amp;b=2">https://example.com/?a=1&amp;b=2</a></p>'
		);
	});

	it('adds the link, unless the text has it already', () => {
		const link = '<a href="https://example.com/">https://example.com/</a>';
		expect(shared({ text: 'Look', url: 'https://example.com/' })).toBe(`<p>Look</p><p>${link}</p>`);
		expect(shared({ text: 'Look: https://example.com/', url: 'https://example.com/' })).toBe(
			`<p>Look: ${link}</p>`
		);
	});

	it('leaves punctuation around an address out of the link', () => {
		expect(shared({ text: '(see https://example.com/a).' })).toBe(
			'<p>(see <a href="https://example.com/a">https://example.com/a</a>).</p>'
		);
		expect(shared({ text: 'https://example.com/a_(b)' })).toBe(
			'<p><a href="https://example.com/a_(b)">https://example.com/a_(b)</a></p>'
		);
	});

	it('escapes HTML, and doesn’t link other schemes', () => {
		expect(shared({ text: '<img src=x onerror=alert(1)> javascript:alert(1)' })).toBe(
			'<p>&lt;img src=x onerror=alert(1)&gt; javascript:alert(1)</p>'
		);
	});

	it('doesn’t repeat a title that is the text as well', () => {
		expect(shared({ title: 'Same', text: 'Same' })).toBe('<p>Same</p>');
	});

	it('is null when nothing was shared', () => {
		expect(shared({ title: ' ', text: '\n' })).toBeNull();
	});
});

describe('saveSharedNote', () => {
	beforeEach(async () => {
		sessionStorage.clear();
		localStorage.clear();
		await Promise.all([db.users.clear(), db.notes.clear(), db.noteKeys.clear()]);
	});

	async function addUser(username: string) {
		const { publicKey, privateKey } = await generateUserKeys();
		const id = crypto.randomUUID();
		await db.users.add({ id, username, publicKey: encodeKey(publicKey) } as User);
		return { id, publicKey, privateKey };
	}

	it('encrypts it for the last user while locked, to be sent once they log in', async () => {
		await addUser('alice');
		const bob = await addUser('bob');
		setLastUsername('bob');

		expect(await saveSharedNote('<p>Secret</p>')).toBe('bob');

		const [note] = await db.notes.toArray();
		expect(note).toMatchObject({ ownerId: bob.id, dirty: 1 });
		expect(new TextDecoder().decode(note.data)).not.toContain('Secret');
		const key = (await db.noteKeys.where({ noteId: note.id, userId: bob.id }).first())!;
		const noteKey = await decryptNoteKey(key.encryptedKey, bob.privateKey);
		expect((await decryptNoteData(note.data, noteKey)).content).toBe('<p>Secret</p>');
	});

	it('is for the user who is logged in, rather than the last one', async () => {
		const alice = await addUser('alice');
		await addUser('bob');
		setLastUsername('bob');
		storeUnlockedSession({ userId: alice.id, privateKey: alice.privateKey, authKey: '' });

		expect(await saveSharedNote('<p>Hi</p>')).toBe('alice');
		expect((await db.notes.toArray()).map((note) => note.ownerId)).toEqual([alice.id]);
	});

	it('saves nothing when nobody has logged in on this device', async () => {
		expect(await saveSharedNote('<p>Hi</p>')).toBeNull();
		expect(await db.notes.count()).toBe(0);
	});
});
