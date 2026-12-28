// userState.svelte.ts
import { liveQuery } from 'dexie';
import { db, type User } from './Database';

class LocalUser {
	#user = $state<User | null>(null);
	#isLoading = $state(true);
	#isMissing = $state(false);
	#subscription: { unsubscribe: () => void } | null = null;

	init(userId: string | undefined) {
		this.#subscription?.unsubscribe();
		this.#isMissing = false;
		if (!userId) {
			this.#isLoading = false;
			this.#user = null;
			return;
		}
		this.#isLoading = true;
		this.#subscription = liveQuery(() => db.users.get(userId)).subscribe((value) => {
			this.#isLoading = false;
			this.#user = value ?? null;
			this.#isMissing = !value;
		});
	}

	get data() {
		return this.#user;
	}
	get isLoading() {
		return this.#isLoading;
	}
	/** Whether the user isn't on this device, e.g. as their account was deleted in another tab. */
	get isMissing() {
		return this.#isMissing;
	}
}

export const localUser = new LocalUser();
