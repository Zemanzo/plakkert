<script lang="ts">
	import type { ChainedCommands, Editor } from '@tiptap/core';
	import BoldIcon from '@iconify-svelte/lucide/bold';
	import CodeIcon from '@iconify-svelte/lucide/code';
	import Heading1Icon from '@iconify-svelte/lucide/heading-1';
	import Heading2Icon from '@iconify-svelte/lucide/heading-2';
	import Heading3Icon from '@iconify-svelte/lucide/heading-3';
	import ItalicIcon from '@iconify-svelte/lucide/italic';
	import LinkIcon from '@iconify-svelte/lucide/link';
	import BulletListIcon from '@iconify-svelte/lucide/list';
	import OutdentIcon from '@iconify-svelte/lucide/list-indent-decrease';
	import IndentIcon from '@iconify-svelte/lucide/list-indent-increase';
	import NumberedListIcon from '@iconify-svelte/lucide/list-ordered';
	import ChecklistIcon from '@iconify-svelte/lucide/list-todo';
	import CodeBlockIcon from '@iconify-svelte/lucide/square-code';
	import StrikethroughIcon from '@iconify-svelte/lucide/strikethrough';
	import QuoteIcon from '@iconify-svelte/lucide/text-quote';
	import UnderlineIcon from '@iconify-svelte/lucide/underline';
	import Button from '../components/Button.svelte';
	import { canIndent, canOutdent, indentItems, isInList, outdentItems } from './IndentItems';
	import { setLink } from './Links';
	import { formatSelection } from './SelectContent';
	import { watchEditor } from './WatchEditor';

	// Buttons for what the editor can also do with Markdown and shortcuts. They're in one row, which
	// scrolls sideways when there's no room for all of them. On touch screens, it only shows while
	// typing: notes open there without the caret, so there's no telling what should be formatted.

	let { editor }: { editor: Editor | undefined } = $props();

	const watched = $derived(watchEditor(editor));

	interface Format {
		label: string;
		icon: typeof BoldIcon;
		isActive: (editor: Editor) => boolean;
		toggle: (chain: ChainedCommands) => ChainedCommands;
	}

	const heading = (level: 1 | 2 | 3, icon: Format['icon']): Format => ({
		label: `Heading ${level}`,
		icon,
		isActive: (editor) => editor.isActive('heading', { level }),
		toggle: (chain) => chain.toggleHeading({ level })
	});
	const format = (
		label: string,
		icon: Format['icon'],
		name: string,
		toggle: Format['toggle']
	): Format => ({ label, icon, isActive: (editor) => editor.isActive(name), toggle });

	const LISTS: Format[] = [
		format('Checklist', ChecklistIcon, 'taskList', (chain) => chain.toggleTaskList()),
		format('Bullet list', BulletListIcon, 'bulletList', (chain) => chain.toggleBulletList()),
		format('Numbered list', NumberedListIcon, 'orderedList', (chain) => chain.toggleOrderedList())
	];
	const OTHERS: Format[] = [
		heading(1, Heading1Icon),
		heading(2, Heading2Icon),
		heading(3, Heading3Icon),
		format('Bold', BoldIcon, 'bold', (chain) => chain.toggleBold()),
		format('Italic', ItalicIcon, 'italic', (chain) => chain.toggleItalic()),
		format('Underline', UnderlineIcon, 'underline', (chain) => chain.toggleUnderline()),
		format('Strikethrough', StrikethroughIcon, 'strike', (chain) => chain.toggleStrike()),
		format('Quote', QuoteIcon, 'blockquote', (chain) => chain.toggleBlockquote()),
		format('Code', CodeIcon, 'code', (chain) => chain.toggleCode()),
		format('Code block', CodeBlockIcon, 'codeBlock', (chain) => chain.toggleCodeBlock())
	];

	/** Whether something goes for the editor as it is now. */
	const check = (test: (editor: Editor) => boolean) => {
		const current = watched();
		return !!current && test(current);
	};
	const inList = $derived(check(isInList));
	const indentable = $derived(check(canIndent));
	const outdentable = $derived(check(canOutdent));
	const inLink = $derived(watched()?.isActive('link') ?? false);

	let linkPopover = $state<HTMLDivElement>();
	let link = $state('');
	let linkProblem = $state(false);

	/** Keeps the focus in the editor, and with it, the keyboard on a touch screen. */
	const keepFocus = (event: MouseEvent) => event.preventDefault();

	function closeLink() {
		linkPopover?.hidePopover();
		editor?.commands.focus();
	}

	function onLinkSubmit(event: SubmitEvent) {
		event.preventDefault();
		if (!editor || !link.trim()) return;
		linkProblem = !setLink(editor, link);
		if (!linkProblem) closeLink();
	}

	function removeLink() {
		editor?.chain().extendMarkRange('link').unsetLink().run();
		closeLink();
	}
</script>

{#snippet formats(list: Format[])}
	{#each list as { label, icon: Icon, isActive, toggle } (label)}
		<button
			aria-label={label}
			title={label}
			aria-pressed={check(isActive)}
			onmousedown={keepFocus}
			onclick={() => editor && toggle(formatSelection(editor)).run()}
		>
			<Icon width="20px" />
		</button>
	{/each}
{/snippet}

<div class="formatting">
	<div class="buttons" role="toolbar" aria-label="Formatting">
		{@render formats(LISTS)}
		{#if inList}
			<!-- Not `disabled`: pressing a disabled button would still take the focus out of the editor. -->
			<button
				aria-label="Outdent"
				title="Outdent (Shift+Tab)"
				aria-disabled={!outdentable}
				onmousedown={keepFocus}
				onclick={() => editor && outdentItems(editor)}
			>
				<OutdentIcon width="20px" />
			</button>
			<button
				aria-label="Indent"
				title="Indent (Tab)"
				aria-disabled={!indentable}
				onmousedown={keepFocus}
				onclick={() => editor && indentable && indentItems(editor)}
			>
				<IndentIcon width="20px" />
			</button>
		{/if}
		{@render formats(OTHERS)}
		<button
			aria-label="Link"
			title="Link"
			aria-pressed={inLink}
			popovertarget="linkOptions"
			onmousedown={keepFocus}
		>
			<LinkIcon width="20px" />
		</button>
	</div>

	<div
		popover
		id="linkOptions"
		bind:this={linkPopover}
		onbeforetoggle={(event) => {
			if (event.newState !== 'open') return;
			link = editor?.getAttributes('link').href ?? '';
			linkProblem = false;
		}}
	>
		<form onsubmit={onLinkSubmit}>
			<!-- Opening this is for typing the link. -->
			<!-- svelte-ignore a11y_autofocus -->
			<input
				aria-label="Link to"
				placeholder="example.com"
				inputmode="url"
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				bind:value={link}
				autofocus
				required
			/>
			<Button class="sm" type="submit">Save</Button>
		</form>
		{#if linkProblem}
			<p class="error" aria-live="polite">That link can’t be used here.</p>
		{/if}
		{#if inLink}
			<button type="button" class="remove" onclick={removeLink}>Remove link</button>
		{/if}
	</div>
</div>

<style>
	.formatting {
		display: flex;
		flex-shrink: 0;
		min-width: 0;
	}

	/* Also while the link is typed, when the caret isn't in the note. */
	@media (pointer: coarse) {
		.formatting {
			display: none;
		}

		:global(.isFocused:has(.ProseMirror:focus)) .formatting,
		.formatting:focus-within,
		.formatting:has(:popover-open) {
			display: flex;
		}
	}

	.buttons {
		display: flex;
		flex: 1;
		gap: var(--spacing-xs);
		min-width: 0;
		overflow-x: auto;
		scrollbar-width: none;

		button {
			display: flex;
			align-items: center;
			justify-content: center;
			flex-shrink: 0;
			width: 36px;
			height: 36px;
			border-radius: var(--radius-lg);
			color: #1119;
			cursor: pointer;

			&:hover {
				color: #161616;
				background-color: #00000016;
			}

			&[aria-pressed='true'] {
				color: #000;
				background-color: #0000002b;
			}

			&[aria-disabled='true'] {
				opacity: 0.4;
				background: none;
				cursor: default;
			}

			/* Inside the button, so the row doesn't cut it off. */
			&:focus-visible {
				outline: 2px solid #000a;
				outline-offset: -2px;
			}
		}
	}

	div[popover] {
		/* Fixed, like the popovers of the note's options. The browser keeps it on the screen. */
		position: fixed;
		position-area: top;
		margin-bottom: var(--spacing-sm);
		padding: var(--spacing-md);
		border-radius: var(--radius-md);
		background: var(--color-background-body);
		color: var(--color-text-primary);

		&:popover-open {
			display: flex;
			flex-direction: column;
			align-items: flex-start;
			gap: var(--spacing-sm);
			width: min(20rem, 85vw);
		}

		/* Without anchor positioning, show it in the middle of the screen instead of the corner. */
		@supports not (position-area: top) {
			margin: auto;
		}
	}

	form {
		display: flex;
		gap: var(--spacing-sm);
		width: 100%;

		input {
			flex: 1;
			min-width: 0;
		}
	}

	.error {
		margin: 0;
		font-size: 0.9rem;
		color: var(--color-red);
	}

	.remove {
		padding: var(--spacing-sm);
		text-decoration: underline;
		cursor: pointer;
	}
</style>
