import { describe, expect, it, vi } from 'vitest';
import { b64, createNote, createUser, db, encryptJson, storedNote } from './testing/fixtures';
import { writeNote, writeResultJson } from './notes';

vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

function setUp(shared = false) {
	const user = createUser();
	const note = createNote(user, { members: shared ? [createUser()] : [] });
	const base = note.updatedAt.getTime();
	const content = (text: string) => b64(encryptJson({ content: text, meta: {} }, note.ring));
	const write = (change: Record<string, unknown>) =>
		db.transaction((tx) => writeNote(tx, user.id, note.id, change));
	return { note, base, content, write };
}

describe('writeNote', () => {
	it('stores a change to the version it has', () => {
		const { note, base, content, write } = setUp();
		const change = { content: content('A'), updatedAt: base + 1, baseUpdatedAt: base };
		expect(write(change).status).toBe(200);
		expect(storedNote(note.id).updatedAt.getTime()).toBe(base + 1);
		// Again, as the response got lost.
		expect(write(change).status).toBe(200);
	});

	it('refuses a newer change to another version, with the note as it is', () => {
		for (const shared of [false, true]) {
			const { note, base, content, write } = setUp(shared);
			write({ content: content('A'), updatedAt: base + 1, baseUpdatedAt: base });
			const stored = storedNote(note.id);
			for (const baseUpdatedAt of [base, null]) {
				const result = write({ content: content('B'), updatedAt: base + 9000, baseUpdatedAt });
				expect(result.status).toBe(409);
				expect(writeResultJson(result)).toMatchObject({
					content: b64(stored.content as Buffer),
					shared
				});
			}
			expect(storedNote(note.id)).toEqual(stored);
		}
	});

	it('lets the last change win for apps that don’t say which version they changed', () => {
		const { base, content, write } = setUp();
		expect(write({ content: content('A'), updatedAt: base + 5 }).status).toBe(200);
		expect(write({ content: content('B'), updatedAt: base + 9 }).status).toBe(200);
		expect(write({ content: content('C'), updatedAt: base + 7 }).status).toBe(409);
	});

	it('refuses a base that isn’t a time', () => {
		const { base, content, write } = setUp();
		const change = { content: content('A'), updatedAt: base + 1 };
		expect(write({ ...change, baseUpdatedAt: 'x' }).status).toBe(400);
	});
});
