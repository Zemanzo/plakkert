import { describe, expect, it } from 'vitest';
import { generateBackupCodes } from './backupCodes';

describe('generateBackupCodes', () => {
	it('makes 10 different codes of two groups of 5', () => {
		const codes = generateBackupCodes();
		expect(codes).toHaveLength(10);
		expect(new Set(codes).size).toBe(10);
		for (const code of codes) expect(code).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
	});

	it('leaves out characters that look alike', () => {
		const characters = generateBackupCodes(200).join('').replace(/-/g, '');
		expect(characters).not.toMatch(/[01oli]/);
		// With 4,000 characters, every one of the 31 shows up.
		expect(new Set(characters).size).toBe(31);
	});
});
