// Users and notes for tests of the server against its database, with real keys, made and sealed
// as the app does. The spec using them mocks `$app/env` so that the database is in memory:
//
//   vi.mock('$app/env', () => ({ building: true }));
//   vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

import { and, eq } from 'drizzle-orm';
import { loadSodium, keysWith, noteKeysAtGeneration, type Keys, type Sodium } from '#lib/keys.js';
import { db } from '../db/index';
import {
	account,
	notes,
	noteVersions,
	oauthClients,
	oauthGrants,
	recoveryKeys,
	session,
	user,
	userNotes
} from '../db/schema';

export const sodium: Sodium = await loadSodium();
export const keys: Keys = keysWith(sodium);

export const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
export const unb64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
export const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** What tests use as the hash of an auth key, with `auth` mocked to match (see `mockAuth`). */
export const hashOf = (authKey: string) => `hash:${authKey}`;

/** For `vi.mock('../auth', mockAuth)`: Better Auth's password hashing, made simple. */
export const mockAuth = () => ({
	auth: {
		$context: Promise.resolve({
			password: {
				hash: async (password: string) => `hash:${password}`,
				verify: async ({ hash, password }: { hash: string; password: string }) =>
					hash === `hash:${password}`
			}
		})
	}
});

export type KeyPairKind = 'xwing' | 'x25519' | 'upgraded';

export interface TestUser {
	id: string;
	username: string;
	authKey: string;
	publicKey: Uint8Array;
	privateKey: Uint8Array;
	legacyPublicKey: Uint8Array | null;
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2)}`;

/**
 * A user with a key pair of the given kind: X-Wing, X25519 alone (an account from before X-Wing),
 * or X-Wing that kept the account's X25519 key.
 */
export function createUser(kind: KeyPairKind = 'xwing', authKey = 'the auth key'): TestUser {
	const id = nextId('user');
	const username = id.toLowerCase();
	let publicKey: Uint8Array;
	let privateKey: Uint8Array;
	let legacyPublicKey: Uint8Array | null = null;
	if (kind === 'xwing') {
		({ publicKey, privateKey } = keys.generateKeyPair());
	} else {
		const old = sodium.crypto_box_keypair();
		if (kind === 'x25519') {
			publicKey = old.publicKey;
			privateKey = old.privateKey;
		} else {
			({ publicKey, privateKey, legacyPublicKey } = keys.upgradeKeyPair(old.privateKey));
		}
	}
	db.insert(user)
		.values({
			id,
			name: '',
			username,
			displayUsername: username,
			email: `${id}@example.com`,
			publicKey: b64(publicKey),
			legacyPublicKey: legacyPublicKey && b64(legacyPublicKey),
			privateKey: 'ZW5jcnlwdGVkIHByaXZhdGUga2V5',
			salt: 'c2FsdA==',
			nonce: 'bm9uY2U=',
			kdfIterations: 600_000
		})
		.run();
	db.insert(account)
		.values({
			id: nextId('account'),
			accountId: id,
			providerId: 'credential',
			userId: id,
			password: hashOf(authKey),
			updatedAt: new Date()
		})
		.run();
	return { id, username, authKey, publicKey, privateKey, legacyPublicKey };
}

/** A key ring of a note at a key generation: random keys, as many as it would have then. */
export const keyRing = (generation = 0) =>
	new Uint8Array(
		Array.from({ length: noteKeysAtGeneration(generation) }, () => [
			...keys.generateNoteKey()
		]).flat()
	);

export interface TestNote {
	id: string;
	ring: Uint8Array;
	updatedAt: Date;
}

export interface NoteOptions {
	text?: string;
	generation?: number;
	exposed?: boolean;
	/** Others who have the note, and how they're sealed for: with their key, by default. */
	members?: TestUser[];
	ownerTags?: string;
	memberTags?: string;
	/** Seal for everyone with X25519, with the X25519 key they have or had. */
	sealWithX25519?: boolean;
	deleted?: boolean;
}

/** Seals a key ring for a user as the app would, or with their X25519 key. */
export function sealFor(member: TestUser, ring: Uint8Array, withX25519 = false) {
	const publicKey = withX25519 ? (member.legacyPublicKey ?? member.publicKey) : member.publicKey;
	return b64(keys.seal(ring, publicKey));
}

/** Encrypts JSON with a note's key ring, as the app does. */
export const encryptJson = (value: unknown, ring: Uint8Array) =>
	Buffer.from(keys.encryptWithNoteKey(JSON.stringify(value), ring));

/** Decrypts JSON encrypted with any key of a ring, and which key it was. */
export function decryptJson(encrypted: Uint8Array, ring: Uint8Array) {
	const { plaintext, keyIndex } = keys.decryptWithNoteKey(encrypted, ring);
	return { value: JSON.parse(text(plaintext)) as unknown, keyIndex };
}

/** A note of the owner's, with its content and tags encrypted with its key ring. */
export function createNote(owner: TestUser, options: NoteOptions = {}): TestNote {
	const id = nextId('note');
	const generation = options.generation ?? 0;
	const ring = keyRing(generation);
	const updatedAt = new Date(Date.now() - 60_000);
	db.insert(notes)
		.values({
			id,
			owner: owner.id,
			content: options.deleted
				? null
				: encryptJson({ content: options.text ?? 'Hello', meta: { color: 'yellow' } }, ring),
			createdAt: updatedAt,
			updatedAt,
			deletedAt: options.deleted ? new Date() : null,
			changedAt: 1,
			keyGeneration: generation,
			keyExposed: options.exposed ?? false
		})
		.run();
	const rows = [
		{ member: owner, permissions: 'edit' as const, tags: options.ownerTags },
		...(options.members ?? []).map((member) => ({
			member,
			permissions: 'edit' as const,
			tags: options.memberTags
		}))
	];
	for (const { member, permissions, tags } of rows) {
		db.insert(userNotes)
			.values({
				userId: member.id,
				noteId: id,
				noteKey: sealFor(member, ring, options.sealWithX25519),
				permissions,
				tags: tags === undefined ? null : encryptJson({ tags: { [tags]: 1 } }, ring),
				tagsUpdatedAt: tags === undefined ? null : updatedAt,
				tagsKeyGeneration: generation,
				changedAt: 1
			})
			.run();
	}
	return { id, ring, updatedAt };
}

/** Adds a version to a note's history, encrypted with its ring as at a key generation. */
export function addVersion(
	noteId: string,
	ring: Uint8Array,
	{
		at,
		keyGeneration = 0,
		text: content = 'Earlier'
	}: { at: Date; keyGeneration?: number; text?: string }
) {
	db.insert(noteVersions)
		.values({
			noteId,
			updatedAt: at,
			content: encryptJson({ content, meta: { color: 'yellow' } }, ring),
			keyGeneration
		})
		.run();
}

/** A note's row as stored. */
export const storedNote = (noteId: string) =>
	db.select().from(notes).where(eq(notes.id, noteId)).get()!;

/** A user's access to a note as stored. */
export const storedAccess = (noteId: string, userId: string) =>
	db
		.select()
		.from(userNotes)
		.where(and(eq(userNotes.noteId, noteId), eq(userNotes.userId, userId)))
		.get();

/** A note's history as stored, oldest first. */
export const storedVersions = (noteId: string) =>
	db
		.select()
		.from(noteVersions)
		.where(eq(noteVersions.noteId, noteId))
		.orderBy(noteVersions.updatedAt)
		.all();

/** A user's row as stored. */
export const storedUser = (userId: string) =>
	db.select().from(user).where(eq(user.id, userId)).get()!;

/** Opens what a user can open, with their private key. */
export const openFor = (member: TestUser, sealed: string) =>
	keys.open(unb64(sealed), member.privateKey);

/** Gives the user an MCP grant, which holds their private key. */
export function addGrant(owner: TestUser) {
	const clientId = nextId('client');
	db.insert(oauthClients)
		.values({ id: clientId, name: 'An app', redirectUris: '[]', createdAt: new Date() })
		.run();
	const id = nextId('grant');
	db.insert(oauthGrants)
		.values({
			id,
			userId: owner.id,
			clientId,
			wrappedKey: Buffer.from('wrapped'),
			scope: 'notes',
			resource: 'https://notes.example.com/mcp',
			createdAt: new Date()
		})
		.run();
	return id;
}

export const grantsOf = (userId: string) =>
	db.select().from(oauthGrants).where(eq(oauthGrants.userId, userId)).all();

/** Gives the user a session, as logging in would. */
export function addSession(owner: TestUser) {
	const id = nextId('session');
	db.insert(session)
		.values({
			id,
			token: nextId('token'),
			userId: owner.id,
			expiresAt: new Date(Date.now() + 86_400_000),
			updatedAt: new Date()
		})
		.run();
	return id;
}

export const sessionsOf = (userId: string) =>
	db.select().from(session).where(eq(session.userId, userId)).all();

/** Gives the user a recovery key, as stored: only its hash and what it encrypts. */
export function addRecoveryKey(owner: TestUser, authKeyHash = 'old-recovery-hash') {
	db.insert(recoveryKeys)
		.values({
			userId: owner.id,
			authKeyHash,
			privateKey: 'b2xkIHByaXZhdGUga2V5',
			nonce: 'b2xkIG5vbmNl',
			createdAt: new Date()
		})
		.run();
}

export const recoveryKeyOf = (userId: string) =>
	db.select().from(recoveryKeys).where(eq(recoveryKeys.userId, userId)).get();

export { db };
