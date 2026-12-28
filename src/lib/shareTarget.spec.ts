import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isForeignReferrer, SHARE_ACTION } from './shareTarget';

describe('the share target', () => {
	it('posts to the path the service worker intercepts, so nothing shared is in an address', () => {
		const { share_target } = JSON.parse(readFileSync('static/manifest.json', 'utf8'));
		expect(share_target).toMatchObject({
			action: SHARE_ACTION,
			method: 'POST',
			params: { title: 'title', text: 'text', url: 'url' }
		});
	});
});

describe('isForeignReferrer', () => {
	const origin = 'https://notes.example';

	it('recognizes other sites', () => {
		expect(isForeignReferrer('https://other.example/page', origin)).toBe(true);
	});

	it.each(['', 'android-app://com.example.app/', 'https://notes.example/'])(
		'allows %j, as when an app shares something',
		(referrer) => {
			expect(isForeignReferrer(referrer, origin)).toBe(false);
		}
	);
});
