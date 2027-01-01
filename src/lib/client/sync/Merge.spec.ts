import { describe, expect, it } from 'vitest';
import { mergeServerNote, mergeServerTags } from './Merge';

const earlier = new Date('2026-01-01T10:00:00.000Z');
const later = new Date('2026-01-01T10:00:00.250Z');

describe('mergeServerNote', () => {
	it('takes notes that only exist on the server', () => {
		expect(mergeServerNote(undefined, { updatedAt: earlier, deletedAt: null })).toBe('take-server');
	});

	it('takes the server version when it is newer', () => {
		expect(mergeServerNote({ updatedAt: earlier }, { updatedAt: later, deletedAt: null })).toBe(
			'take-server'
		);
	});

	it('keeps the local version when it is newer or the same', () => {
		expect(mergeServerNote({ updatedAt: later }, { updatedAt: earlier, deletedAt: null })).toBe(
			'keep-local'
		);
		expect(mergeServerNote({ updatedAt: later }, { updatedAt: later, deletedAt: null })).toBe(
			'keep-local'
		);
	});

	it('keeps changes that are sent next, unless the user may only view the note now', () => {
		const local = { updatedAt: earlier, dirty: 1 as const, base: null };
		const server = { updatedAt: later, deletedAt: null };
		expect(mergeServerNote(local, server)).toBe('keep-local');
		expect(mergeServerNote(local, { ...server, permissions: 'view' })).toBe('take-server');
		// Made by an app that didn't remember which version it changed.
		expect(mergeServerNote({ ...local, base: undefined }, server)).toBe('take-server');
	});

	it('deletes local notes that were deleted on the server, even with newer local edits', () => {
		expect(mergeServerNote({ updatedAt: later }, { updatedAt: earlier, deletedAt: earlier })).toBe(
			'delete-local'
		);
	});

	it('ignores server deletions of notes that are already deleted or unknown locally', () => {
		expect(
			mergeServerNote(
				{ updatedAt: earlier, deletedAt: earlier },
				{ updatedAt: later, deletedAt: later }
			)
		).toBe('keep-local');
		expect(mergeServerNote(undefined, { updatedAt: later, deletedAt: later })).toBe('keep-local');
	});

	it('keeps a local deletion that has not been pushed yet', () => {
		expect(
			mergeServerNote(
				{ updatedAt: earlier, deletedAt: earlier, dirty: 1 },
				{ updatedAt: later, deletedAt: null }
			)
		).toBe('keep-local');
	});

	it('brings back a note whose deletion was pushed, when the server has it again', () => {
		// As after restoring a backup, which keeps the note's own time, from before the deletion.
		expect(
			mergeServerNote(
				{ updatedAt: later, deletedAt: later, dirty: 0 },
				{ updatedAt: earlier, deletedAt: null }
			)
		).toBe('take-server');
	});
});

describe('mergeServerTags', () => {
	it('takes tags from the server when there are none locally', () => {
		expect(mergeServerTags(undefined, { tagsUpdatedAt: earlier })).toBe('take-server');
		expect(mergeServerTags({}, { tagsUpdatedAt: earlier })).toBe('take-server');
	});

	it('keeps local tags when the server has none', () => {
		expect(mergeServerTags({ tagsUpdatedAt: earlier }, { tagsUpdatedAt: null })).toBe('keep-local');
	});

	it('takes whichever tags were changed last', () => {
		expect(mergeServerTags({ tagsUpdatedAt: earlier }, { tagsUpdatedAt: later })).toBe(
			'take-server'
		);
		expect(mergeServerTags({ tagsUpdatedAt: later }, { tagsUpdatedAt: earlier })).toBe(
			'keep-local'
		);
		expect(mergeServerTags({ tagsUpdatedAt: later }, { tagsUpdatedAt: later })).toBe('keep-local');
	});
});
