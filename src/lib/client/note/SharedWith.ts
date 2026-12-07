import type { SyncedSettings } from '../settings/SyncedSettings';

// The users someone shared notes with, to pick from when sharing another one. They're part of the
// settings that sync, so they're encrypted, and stay when a note isn't shared anymore.

/** Anyone beyond these, whom a note was last shared with the longest ago, is forgotten. */
export const MAX_SHARED_WITH = 20;

/** Puts a user first, as the one a note was shared with last. */
export function withSharedWith(settings: SyncedSettings, username: string): SyncedSettings {
	const others = settings.sharedWith.filter((other) => other !== username);
	return { ...settings, sharedWith: [username, ...others].slice(0, MAX_SHARED_WITH) };
}

export function withoutSharedWith(settings: SyncedSettings, username: string): SyncedSettings {
	return { ...settings, sharedWith: settings.sharedWith.filter((other) => other !== username) };
}

/** Who to suggest: those matching what was typed, whom the note isn't shared with already. */
export function suggestSharedWith(sharedWith: string[], typed: string, current: string[]) {
	const query = typed.trim().toLowerCase();
	return sharedWith.filter((name) => name.includes(query) && !current.includes(name));
}
