<script lang="ts">
	import type { Editor } from '@tiptap/core';
	import RedoIcon from '@iconify-svelte/lucide/redo-2';
	import UndoIcon from '@iconify-svelte/lucide/undo-2';
	import { watchEditor } from './WatchEditor';

	// These don't focus the editor, which would bring up the keyboard on a touch screen.

	let { editor }: { editor: Editor | undefined } = $props();

	const watched = $derived(watchEditor(editor));
	const canUndo = $derived(watched()?.can().undo() ?? false);
	const canRedo = $derived(watched()?.can().redo() ?? false);

	/** Keeps the focus where it is, so the keyboard on a touch screen stays if it's there. */
	const keepFocus = (event: MouseEvent) => event.preventDefault();
</script>

<!-- Not `disabled`: pressing a disabled button would still take the focus out of the editor. -->
<button
	aria-label="Undo"
	title="Undo (Ctrl+Z)"
	aria-disabled={!canUndo}
	onmousedown={keepFocus}
	onclick={() => canUndo && editor?.commands.undo()}
>
	<UndoIcon width="20px" />
</button>
<button
	aria-label="Redo"
	title="Redo (Ctrl+Shift+Z)"
	aria-disabled={!canRedo}
	onmousedown={keepFocus}
	onclick={() => canRedo && editor?.commands.redo()}
>
	<RedoIcon width="20px" />
</button>

<style>
	button {
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
		width: 36px;
		height: 36px;
		border-radius: 50%;
		cursor: pointer;

		&:hover {
			color: #161616;
			background-color: #00000016;
		}

		&[aria-disabled='true'] {
			opacity: 0.4;
			background: none;
			cursor: default;
		}
	}
</style>
