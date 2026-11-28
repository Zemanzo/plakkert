/** Lowercase letters and digits, without the ones that look alike: 0 and o, 1, l and i. */
const BACKUP_CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/**
 * Backup codes that are easy to read back from paper and type: 10 characters (about 49 bits),
 * like `k7m2q-x9hfa`. Guessing is held off by the two-factor plugin's limits anyway.
 */
export function generateBackupCodes(count = 10) {
	const character = () => {
		// Only bytes below a multiple of the alphabet's length, so every character is as likely.
		const limit = 256 - (256 % BACKUP_CODE_ALPHABET.length);
		for (;;) {
			const [byte] = crypto.getRandomValues(new Uint8Array(1));
			if (byte < limit) return BACKUP_CODE_ALPHABET[byte % BACKUP_CODE_ALPHABET.length];
		}
	};
	return Array.from({ length: count }, () => {
		const code = Array.from({ length: 10 }, character).join('');
		return `${code.slice(0, 5)}-${code.slice(5)}`;
	});
}
