import { describe, expect, it } from 'vitest';
import {
	MAX_SHARED_WITH,
	suggestSharedWith,
	withoutSharedWith,
	withSharedWith
} from './SharedWith';

const settings = (...sharedWith: string[]) => ({ tagOrder: ['work'], sharedWith });

describe('remembering who notes were shared with', () => {
	it('puts whom a note was shared with last first, once, and keeps the other settings', () => {
		expect(withSharedWith(settings('alice', 'bob'), 'bob')).toEqual(settings('bob', 'alice'));
		expect(withSharedWith(settings('alice'), 'carol')).toEqual(settings('carol', 'alice'));
	});

	it('forgets whom a note was shared with the longest ago when there are too many', () => {
		const names = Array.from({ length: MAX_SHARED_WITH }, (_, i) => `user${i}`);
		const { sharedWith } = withSharedWith(settings(...names), 'new');
		expect(sharedWith).toEqual(['new', ...names.slice(0, -1)]);
	});

	it('forgets someone', () => {
		expect(withoutSharedWith(settings('alice', 'bob'), 'alice')).toEqual(settings('bob'));
	});
});

describe('suggesting who to share with', () => {
	it('suggests everyone until something is typed', () => {
		expect(suggestSharedWith(['bob', 'alice'], ' ', [])).toEqual(['bob', 'alice']);
	});

	it('only suggests names that match, however they are typed', () => {
		expect(suggestSharedWith(['bob', 'alice'], ' AL', [])).toEqual(['alice']);
	});

	it('leaves out whom the note is shared with already', () => {
		expect(suggestSharedWith(['bob', 'alice'], '', ['bob'])).toEqual(['alice']);
	});
});
