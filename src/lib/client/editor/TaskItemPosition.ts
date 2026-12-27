import { Extension } from '@tiptap/core';

/**
 * Lets checklist items that were moved down when they were checked remember where they were, for
 * when they're unchecked (see MoveCheckedItems.ts). It's kept in the note, so it's still known
 * after closing it, and on other devices. Items without it are written as they always were.
 */
export const TaskItemPosition = Extension.create({
	name: 'taskItemPosition',

	addGlobalAttributes() {
		return [
			{
				types: ['taskItem'],
				attributes: {
					position: {
						default: null,
						// The new item when splitting one, e.g. with Enter, was never anywhere else.
						keepOnSplit: false,
						parseHTML: (element: HTMLElement) => {
							const position = element.getAttribute('data-position');
							return position && /^\d{1,6}$/.test(position) ? Number(position) : null;
						},
						renderHTML: ({ position }: { position?: number | null }) =>
							typeof position === 'number' ? { 'data-position': position } : {}
					}
				}
			}
		];
	}
});

export interface ChecklistItem {
	checked: boolean;
	/** Where it was in the list when it was checked, counting the items moved down before it. */
	position: number | null;
}

/**
 * The items, by their index, in the order they'd be in if none of them had moved down when they
 * were checked. Those that did go back to their positions, and the others fill the places between
 * them, in the order they're in. With items that were added or removed since, it's approximate.
 */
function originalOrder(items: ChecklistItem[]) {
	const moved: { index: number; position: number }[] = [];
	const order: number[] = [];
	items.forEach(({ checked, position }, index) => {
		if (checked && position !== null) moved.push({ index, position });
		else order.push(index);
	});
	// From the first to the last, so each ends up where it was. Beyond the end is at the end.
	moved.sort((a, b) => a.position - b.position);
	for (const { index, position } of moved) order.splice(position, 0, index);
	return order;
}

/** The position an item should remember when it's checked. */
export function positionOf(items: ChecklistItem[], index: number) {
	const before = items.map((item, i) => (i === index ? { ...item, position: null } : item));
	return originalOrder(before).indexOf(index);
}

/**
 * Where an item goes when it's unchecked.
 *
 * @returns The index of the item it goes in front of, or the number of items to put it last.
 */
export function uncheckedTarget(items: ChecklistItem[], index: number) {
	const isUnchecked = (i: number) => i !== index && !items[i].checked;
	if (items[index].position !== null) {
		const order = originalOrder(
			items.map((item, i) => (i === index ? { ...item, checked: true } : item))
		);
		const next = order.slice(order.indexOf(index) + 1).find(isUnchecked);
		if (next !== undefined) return next;
	}
	// After the last item that isn't checked: that's where it was, or where it was isn't known.
	return items.findLastIndex((_, i) => isUnchecked(i)) + 1;
}
