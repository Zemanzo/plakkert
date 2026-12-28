<script lang="ts">
	import AnchoredDialog from '../components/AnchoredDialog.svelte';
	import Button from '../components/Button.svelte';
	import { localUser } from '../User.svelte';
	import { db } from '../Database';
	import { getUnlockedSession, REMEMBERED_SESSION_DAYS } from '../auth/Session';
	import { decodeKey } from '../cryptography/PrivateKey';
	import { fileDrop } from '../components/FileDrop';
	import { IMPORT_SOURCES, type ImportSource, type ImportSourceId } from '../import';
	import { prepareImport, saveImport } from '../import/ImportNotes';
	import type { ImportPlan } from '../import/ImportPlan';
	import { tagHref } from '../tags/TagLinks';
	import AccountDeletion from './AccountDeletion.svelte';
	import BackupSettings from './BackupSettings.svelte';
	import ExportAll from './ExportAll.svelte';
	import HistorySettings from './HistorySettings.svelte';
	import McpSettings from './McpSettings.svelte';
	import PasswordSettings from './PasswordSettings.svelte';
	import RecoveryKeySettings from './RecoveryKeySettings.svelte';
	import TwoFactorSettings from './TwoFactorSettings.svelte';
	import { defaultPreferences, preferencesOf, type Preferences } from './Preferences';

	// The AGPL asks that people using a changed version of the app can get its source: point this at
	// yours if you change it.
	const SOURCE_URL = 'https://github.com/Zemanzo/plakkert';

	let settings = $state<Preferences>(
		localUser.data ? preferencesOf(localUser.data) : { ...defaultPreferences }
	);
	let hasLoadedInitialSettings = $state(false);

	$effect(() => {
		if (!localUser.isLoading && localUser.data && !hasLoadedInitialSettings) {
			settings = preferencesOf(localUser.data);
			hasLoadedInitialSettings = true;
		}
	});

	let hasChanges = $derived.by(() => {
		if (!localUser.data) return false;
		return JSON.stringify(settings) !== JSON.stringify(preferencesOf(localUser.data));
	});

	async function saveChanges() {
		// The layout applies preferences such as the theme when the user record changes.
		await db.users.update(localUser.data!.id, { preferences: $state.snapshot(settings) });
	}

	// One import at a time: the file is read first, and what it will import is shown, so the user
	// can confirm it before anything is saved.
	type ImportState = { source: ImportSourceId } & (
		| { step: 'reading'; done: number; total: number }
		| { step: 'confirming'; plan: ImportPlan }
		| { step: 'saving'; plan: ImportPlan; done: number }
		| { step: 'done'; plan: ImportPlan }
		| { step: 'failed'; error: string }
	);
	let importState = $state<ImportState | null>(null);
	let mcpAvailable = $state(false);
	const isImporting = $derived(importState?.step === 'reading' || importState?.step === 'saving');
	const fileInputs = $state<Partial<Record<ImportSourceId, HTMLInputElement>>>({});

	// The user with their keys, for importing and exporting notes.
	const importingUser = () => {
		const user = localUser.data!;
		return {
			id: user.id,
			publicKeyUint8: decodeKey(user.publicKey),
			decodedPrivateKey: getUnlockedSession()!.privateKey
		};
	};

	function showImportError(source: ImportSource, error: unknown) {
		console.warn('Import failed', error);
		importState = {
			source: source.id,
			step: 'failed',
			error: error instanceof Error ? error.message : 'The notes couldn’t be imported.'
		};
	}

	async function readImport(source: ImportSource, file: File) {
		importState = { source: source.id, step: 'reading', done: 0, total: 0 };
		try {
			const plan = await prepareImport(source, file, importingUser(), (done, total) => {
				importState = { source: source.id, step: 'reading', done, total };
			});
			importState = { source: source.id, step: 'confirming', plan };
		} catch (error) {
			showImportError(source, error);
		}
	}

	async function confirmImport(plan: ImportPlan) {
		const source = plan.source.id;
		importState = { source, step: 'saving', plan, done: 0 };
		try {
			await saveImport(plan, importingUser(), (done) => {
				importState = { source, step: 'saving', plan, done };
			});
			importState = { source, step: 'done', plan };
		} catch (error) {
			showImportError(plan.source, error);
		}
	}

	const notesCount = (count: number) => (count === 1 ? '1 note' : `${count} notes`);
	const were = (count: number) => (count === 1 ? 'was' : 'were');
	const MAX_FAILED_NAMES = 3;
</script>

<section>
	{#if localUser.isLoading}
		<p>Loading settings...</p>
	{:else if !localUser.data}
		<p>Please log in to view and edit your settings.</p>
	{:else}
		<div class="saveState">
			{#if hasChanges}
				<Button onclick={saveChanges}>Save Changes</Button>
			{:else}
				<p class="saved">All changes saved.</p>
			{/if}
			<p class="loggedInAs">Logged in as {localUser.data.username}</p>
		</div>
		<!-- The sections fill one column after the other, all in CSS. Once they're loaded, they don't
		     change size, as that can move them to another column: what would make them, e.g. a form,
		     opens in a dialog. Only MCP still does, e.g. when changing what an app may do. -->
		<div class="columns">
			<div class="sections">
				<div class="preferencesList">
					<h2>Preferences</h2>
					<div class="preferenceItem">
						<label for="pref-theme">Theme</label>
						<select id="pref-theme" bind:value={settings.theme}>
							<option value="system">System</option>
							<option value="light">Light</option>
							<option value="dark">Dark</option>
						</select>
					</div>
					<div class="preferenceItem">
						<div>
							<label for="pref-twoColumns">Two notes side by side</label>
							<p>
								On narrow screens such as phones, show two smaller notes per row instead of one.
							</p>
						</div>
						<input
							id="pref-twoColumns"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.twoColumnsOnNarrowScreens}
						/>
					</div>
					<div class="preferenceItem">
						<div>
							<label for="pref-tallLongNotes">Taller long notes</label>
							<p>Show notes with a lot of content twice as tall.</p>
						</div>
						<input
							id="pref-tallLongNotes"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.tallLongNotes}
						/>
					</div>
					<div class="preferenceItem">
						<div>
							<label for="pref-hideTags">Hide the tags of hidden notes</label>
						</div>
						<input
							id="pref-hideTags"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.hideTagsOfHiddenNotes}
						/>
					</div>
					<div class="preferenceItem">
						<div>
							<label for="pref-moveChecked">Move checked items down</label>
							<p>
								When you check an item in a checklist, move it to the bottom of the list. Unchecking
								it moves it back to where it was.
							</p>
						</div>
						<input
							id="pref-moveChecked"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.moveCheckedItemsDown}
						/>
					</div>
					<div class="preferenceItem">
						<div>
							<label for="pref-formattingBar">Show formatting buttons</label>
							<p>
								Show buttons for bold, lists, links and more below an open note. Markdown and
								keyboard shortcuts work either way.
							</p>
						</div>
						<input
							id="pref-formattingBar"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.showFormattingBar}
						/>
					</div>
				</div>
				<div class="preferencesList">
					<h2>Security</h2>
					<div class="preferenceItem">
						<div>
							<label for="security-stayLoggedIn">Stay logged in</label>
							<p>
								Remain logged in until {REMEMBERED_SESSION_DAYS} days of inactivity.
							</p>
						</div>
						<input
							id="security-stayLoggedIn"
							class="themedCheckbox"
							type="checkbox"
							bind:checked={settings.stayLoggedIn}
						/>
					</div>
					<PasswordSettings username={localUser.data.username} />
					<RecoveryKeySettings username={localUser.data.username} />
					<TwoFactorSettings username={localUser.data.username} />
					<AccountDeletion username={localUser.data.username} />
				</div>
				<div class="preferencesList">
					<h2>Note history</h2>
					<HistorySettings userId={localUser.data.id} />
				</div>
				<div class="preferencesList">
					<h2>Import</h2>
					{#each IMPORT_SOURCES as source (source.id)}
						{@const state = importState?.source === source.id ? importState : null}
						<div
							class="preferenceItem"
							{@attach fileDrop((file) => readImport(source, file), !isImporting)}
						>
							<div>
								<label for="import-{source.id}">{source.name}</label>
								<p>{source.description} Imported notes get the tag “{source.tag}”.</p>
							</div>
							<input
								bind:this={fileInputs[source.id]}
								id="import-{source.id}"
								type="file"
								accept={source.accept}
								hidden
								onchange={(event) => {
									const file = event.currentTarget.files?.[0];
									event.currentTarget.value = '';
									if (file) readImport(source, file);
								}}
							/>
							<Button
								class="sm"
								style="anchor-name: --import-{source.id}"
								disabled={isImporting}
								onclick={() => fileInputs[source.id]?.click()}
							>
								Choose file
							</Button>
							<AnchoredDialog
								anchor="--import-{source.id}"
								open={state !== null}
								title="Import from {source.name}"
								dismissible={!isImporting}
								onclose={() => {
									if (!isImporting) importState = null;
								}}
							>
								{#if state}
									<div class="importStatus" aria-live="polite">
										{#if state.step === 'failed'}
											<p class="error">{state.error}</p>
											<div class="importActions">
												<Button class="sm" onclick={() => (importState = null)}>OK</Button>
											</div>
										{:else if state.step === 'reading'}
											<p>
												{state.total > 0
													? `Reading notes… ${state.done} of ${state.total}`
													: 'Reading the file…'}
											</p>
										{:else if state.step === 'saving'}
											<p>Saving notes… {state.done} of {state.plan.notes.length}</p>
										{:else if state.step === 'done'}
											<p>
												Imported {notesCount(state.plan.notes.length)}.
												<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- tagHref resolves it -->
												<a href={tagHref(source.tag)}>View them</a>
											</p>
											<div class="importActions">
												<Button class="sm" onclick={() => (importState = null)}>OK</Button>
											</div>
										{:else}
											{@const { notes, archived, labels, duplicates, trashed, failed } = state.plan}
											<p class="importSummary">
												{notes.length > 0
													? `Ready to import ${notesCount(notes.length)}${archived > 0 ? `, of which ${archived} to the archive` : ''}.`
													: 'There are no new notes to import.'}
											</p>
											{#if labels.length > 0}
												<p>
													{labels.length === 1
														? 'Their label becomes a tag:'
														: `Their ${labels.length} labels become tags:`}
												</p>
												<ul class="importLabels">
													{#each labels as label (label.name)}
														<li title={notesCount(label.notes)}>
															{label.name}
															<span class="count">{label.notes}</span>
															{#if !label.isNewTag}<span class="existing">existing tag</span>{/if}
														</li>
													{/each}
												</ul>
											{/if}
											{#if duplicates > 0}
												<p>
													Skipping {notesCount(duplicates)} that {were(duplicates)} imported before.
												</p>
											{/if}
											{#if trashed > 0}
												<p>Leaving out {notesCount(trashed)} that {were(trashed)} in the trash.</p>
											{/if}
											{#if failed.length > 0}
												<p class="error">
													{failed.length === 1 ? '1 file' : `${failed.length} files`} couldn’t be read:
													{failed.slice(0, MAX_FAILED_NAMES).join(', ')}{failed.length >
													MAX_FAILED_NAMES
														? ` and ${failed.length - MAX_FAILED_NAMES} more`
														: ''}.
												</p>
											{/if}
											<div class="importActions">
												{#if notes.length > 0}
													<Button class="sm" onclick={() => confirmImport(state.plan)}>
														Import {notesCount(notes.length)}
													</Button>
												{/if}
												<Button
													class="sm"
													--bg="var(--color-input-background)"
													--text="var(--color-text-primary)"
													onclick={() => (importState = null)}
												>
													{notes.length > 0 ? 'Cancel' : 'OK'}
												</Button>
											</div>
										{/if}
									</div>
								{/if}
							</AnchoredDialog>
						</div>
					{/each}
				</div>
				<div class="preferencesList">
					<h2>Export</h2>
					<ExportAll getUser={importingUser} />
				</div>
				<div class="preferencesList">
					<h2>Backup</h2>
					<BackupSettings />
				</div>
				<!-- Only when the server offers MCP, which it finds out itself. -->
				<div class="preferencesList" hidden={!mcpAvailable}>
					<h2>MCP</h2>
					<McpSettings onAvailable={(available) => (mcpAvailable = available)} />
				</div>
			</div>
		</div>
		<footer>
			<a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">Source code</a>
			<span aria-hidden="true">·</span>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- a file the build writes, not a page -->
			<a href="/licenses.txt" target="_blank" rel="noopener noreferrer">Open-source licenses</a>
		</footer>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		flex: 1;
		overflow: auto;
		/* So what's positioned absolutely in it, e.g. text only for screen readers, scrolls along.
		   Otherwise it makes the whole page higher, which then gets a scrollbar too. */
		position: relative;
		/* So a scrollbar coming or going doesn't change how many columns fit. */
		scrollbar-gutter: stable;
		/* For the height of the columns, which is what these two leave of it. */
		container-type: size;
		--save-state-height: 2.75rem;
		--footer-height: calc(var(--spacing-xxl) + 1.5rem);

		/* As high as the button, so the page doesn't shift when it shows up. Not shrinking, as the
		   section's other content may be taller than the section. */
		.saveState {
			flex: none;
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: var(--spacing-md);
			height: var(--save-state-height);

			p {
				color: var(--color-text-muted);
			}

			.saved {
				font-style: italic;
			}

			.loggedInAs {
				margin-left: auto;
				overflow: hidden;
				text-overflow: ellipsis;
				white-space: nowrap;
			}
		}

		/* Not shrinking, like the save state. At the bottom of the screen, also when the settings
		   don't reach that far, and at least the padding below them when they reach further. */
		footer {
			flex: none;
			display: flex;
			flex-wrap: wrap;
			align-content: end;
			gap: var(--spacing-sm);
			min-height: var(--footer-height);
			margin-top: auto;
			padding-top: var(--spacing-xxl);
			color: var(--color-text-muted);
			font-size: 0.875rem;
		}

		/* Columns of a fixed width, as many as fit. */
		.columns {
			--column-width: 60ch;
			--column-gap: calc(var(--spacing-xxl) * 2);
			flex: none;
			display: grid;
			grid-template-columns: repeat(auto-fill, min(var(--column-width), 100%));
			column-gap: var(--column-gap);
		}

		/* The sections fill the height of a column before going on in the next, without being split.
		   When they don't fit in the columns that way, these get higher, as evenly as they can, and
		   the settings scroll. The grid makes this as wide as its columns together, so these are
		   exactly as wide. */
		.sections {
			grid-column: 1 / -1;
			columns: var(--column-width);
			column-gap: var(--column-gap);

			/* Columns are balanced, so by themselves they'd be as low as they can. They're never lower
			   than what can't be split, though, so this makes them at least as high as the room there
			   is, without taking any. (With column-fill: auto, they'd need a fixed height, and go off
			   screen when that's too low. A height in percent doesn't work in Firefox.) */
			&::before {
				content: '';
				float: left;
				width: 0;
				height: calc(100cqh - var(--save-state-height) - var(--footer-height));
				break-inside: avoid;
			}

			> .preferencesList {
				break-inside: avoid;

				&[hidden] {
					display: none;
				}

				&:not(:last-child, :has(+ [hidden])) {
					margin-bottom: var(--spacing-xxl);
				}
			}
		}

		.preferencesList {
			display: flex;
			flex-direction: column;
			max-width: min(60ch, 100%);
			gap: var(--spacing-sm);

			.preferenceItem {
				display: flex;
				justify-content: space-between;
				align-items: center;
				gap: var(--spacing-md);
				min-height: 3rem;
				padding: var(--spacing-sm) var(--spacing-md);
				background-color: #fff1;

				&:nth-child(2) {
					border-radius: var(--radius-md) var(--radius-md) 0 0;
				}
				&:last-child {
					border-radius: 0 0 var(--radius-md) var(--radius-md);
				}
				&:nth-child(2):last-child {
					border-radius: var(--radius-md);
				}

				label {
					font-weight: 500;
					min-width: min(200px, 50%);
				}

				p {
					font-size: 0.8rem;
					color: var(--color-text-muted);
					line-height: 1.2;
				}

				.importStatus {
					display: flex;
					flex-direction: column;
					gap: var(--spacing-sm);
					margin-block: var(--spacing-md) var(--spacing-sm);

					p {
						color: var(--color-text-primary);
					}

					.importSummary {
						font-size: 0.9rem;
						font-weight: 500;
					}

					a {
						text-decoration: underline;
					}

					.error {
						color: var(--color-red);
					}
				}

				.importLabels {
					display: flex;
					flex-wrap: wrap;
					gap: var(--spacing-xs) var(--spacing-sm);
					font-size: 0.8rem;

					li {
						display: flex;
						align-items: center;
						gap: var(--spacing-sm);
						padding: var(--spacing-xs) var(--spacing-md);
						border-radius: 999px;
						background: var(--color-input-background);
					}

					.count,
					.existing {
						color: var(--color-text-muted);
					}
				}

				.importActions {
					display: flex;
					gap: var(--spacing-sm);
					margin-top: var(--spacing-xs);
				}

				/* Set by the fileDrop attachment. */
				&:global([data-dropping]) {
					outline: 2px dashed var(--color-yellow);
					outline-offset: -2px;
				}
			}
		}
	}
</style>
