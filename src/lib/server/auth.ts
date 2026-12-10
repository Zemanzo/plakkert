import { betterAuth } from 'better-auth/minimal';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { twoFactor, username } from 'better-auth/plugins';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { sveltekitCookies } from 'better-auth/svelte-kit';
import { ORIGIN, BETTER_AUTH_SECRET, REGISTRATION, INVITE_CODE } from '$app/env/private';
import { getRequestEvent } from '$app/server';
import { db } from '#lib/server/db/index.js';
import { INVITE_CODE_HEADER } from '#lib/registration.js';
import { checkSignUp, resolveRegistrationMode } from '#lib/server/registration.js';
import { generateBackupCodes } from '#lib/server/backupCodes.js';
import { signUpKeysProblem } from '#lib/server/keys.js';

export const registrationMode = resolveRegistrationMode(REGISTRATION, INVITE_CODE);

export const auth = betterAuth({
	baseURL: ORIGIN,
	secret: BETTER_AUTH_SECRET,
	database: drizzleAdapter(db, { provider: 'sqlite' }),
	emailAndPassword: { enabled: true, disableSignUp: registrationMode === 'closed' },
	hooks: {
		// Checked here rather than on the register page, so it also applies to anyone calling the
		// sign-up endpoint directly. Better Auth also rate limits sign-up attempts, which makes
		// guessing the invite code impractical.
		before: createAuthMiddleware(async (ctx) => {
			// With only a session, update-user could replace the keys, which would lock the user out
			// of their notes or have shares encrypted for someone else, or change the username, which
			// the auth key is derived from. The app doesn't use it: the keys change, along with the
			// password, at /api/user/password, which needs the current password.
			if (ctx.path === '/update-user') {
				throw new APIError('FORBIDDEN', {
					message: 'Users can’t be changed here',
					code: 'UPDATE_USER_DISABLED'
				});
			}
			if (!ctx.path.startsWith('/sign-up')) return;
			const problem = checkSignUp(
				registrationMode,
				INVITE_CODE,
				ctx.headers?.get(INVITE_CODE_HEADER)
			);
			if (problem) throw new APIError('FORBIDDEN', problem);
			// Keys that aren't keys would lock the user out of everything that's sealed for them.
			const keysProblem = signUpKeysProblem(ctx.body);
			if (keysProblem) {
				throw new APIError('BAD_REQUEST', { message: keysProblem, code: 'INVALID_KEYS' });
			}
		})
	},
	user: {
		additionalFields: {
			publicKey: {
				type: 'string',
				required: true,
				input: true
			},
			// For accounts from before X-Wing: the X25519 public key they had, to open what's still
			// sealed to it, and to restore backups made with it. See `#lib/keys.js`.
			legacyPublicKey: {
				type: 'string',
				required: false,
				input: true
			},
			privateKey: {
				// encrypted
				type: 'string',
				required: true,
				input: true
			},
			salt: {
				type: 'string',
				required: true,
				input: true
			},
			nonce: {
				type: 'string',
				required: true,
				input: true
			},
			// PBKDF2 iterations used to derive the key that encrypts the private key
			kdfIterations: {
				type: 'number',
				required: false,
				defaultValue: 100_000,
				input: true
			}
		}
	},
	plugins: [
		username(),
		// Optional two-factor authentication with an authenticator app, and backup codes for when
		// the user loses it. It guards logging in, and so the encrypted private key and notes on the
		// server; the private key itself is still unlocked with the password. Codes are checked
		// with a limit per sign-in and per account, and the secrets are stored encrypted with
		// BETTER_AUTH_SECRET.
		twoFactor({
			issuer: 'Plakkert',
			backupCodeOptions: { customBackupCodesGenerate: () => generateBackupCodes() }
		}),
		sveltekitCookies(getRequestEvent) // make sure this is the last plugin in the array
	]
});
