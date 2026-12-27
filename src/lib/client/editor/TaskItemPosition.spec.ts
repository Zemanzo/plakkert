import { describe, expect, it } from 'vitest';
import { positionOf, uncheckedTarget, type ChecklistItem } from './TaskItemPosition';

type Item = ChecklistItem & { name: string };

/** Checks or unchecks an item, and moves it like the editor does. */
function toggle(items: Item[], name: string): Item[] {
	const index = items.findIndex((item) => item.name === name);
	const checked = !items[index].checked;
	const toggled = items.map((item, i) => (i === index ? { ...item, checked } : item));
	const item = { ...toggled[index], position: checked ? positionOf(toggled, index) : null };
	const target = checked ? items.length : uncheckedTarget(toggled, index);
	const others = toggled.filter((_, i) => i !== index);
	others.splice(target > index ? target - 1 : target, 0, item);
	return others;
}

const list = (names: string): Item[] =>
	[...names].map((name) => ({ name, checked: false, position: null }));
const names = (items: Item[]) => items.map((item) => item.name).join('');

/** Every order the characters can be in. */
function permutations(text: string): string[] {
	if (text.length < 2) return [text];
	return [...text].flatMap((first, i) =>
		permutations(text.slice(0, i) + text.slice(i + 1)).map((rest) => first + rest)
	);
}

describe('unchecking items', () => {
	it('counts the items that moved down before it', () => {
		// B was second, also with A gone from before it.
		const checked = toggle(toggle(list('ABCD'), 'B'), 'A');
		expect(names(checked)).toBe('CDBA');
		expect(names(toggle(checked, 'B'))).toBe('BCDA');
		expect(names(toggle(toggle(checked, 'B'), 'A'))).toBe('ABCD');
	});

	it('brings back the original order, whatever order they’re checked and unchecked in', () => {
		for (const checkOrder of permutations('ABCD')) {
			for (const uncheckOrder of permutations('ABCD')) {
				let items = list('ABCD');
				for (const name of checkOrder) items = toggle(items, name);
				expect(names(items)).toBe(checkOrder);
				for (const name of uncheckOrder) {
					items = toggle(items, name);
					// The unchecked items are in their original order all along.
					const unchecked = names(items.filter((item) => !item.checked));
					expect(unchecked).toBe([...unchecked].sort().join(''));
					expect(names(items).startsWith(unchecked)).toBe(true);
				}
				expect(names(items)).toBe('ABCD');
			}
		}
	});

	it('also when checking some again in between', () => {
		let items = list('ABCDE');
		for (const name of 'DBDAEBDBCAEDCB') items = toggle(items, name);
		for (const { name, checked } of items) if (checked) items = toggle(items, name);
		expect(names(items)).toBe('ABCDE');
	});

	it('puts items added since after it, when they were added at the end', () => {
		const items = toggle(list('ABC'), 'B');
		items.splice(2, 0, ...list('D'));
		expect(names(items)).toBe('ACDB');
		expect(names(toggle(items, 'B'))).toBe('ABCD');
	});

	it('puts an item whose place is gone, or not known, after those that aren’t checked', () => {
		const beyond = { name: 'X', checked: true, position: 999 };
		expect(names(toggle([...list('AB'), beyond], 'X'))).toBe('ABX');
		const unknown = [...list('AB'), { ...beyond, name: 'Y', position: null }];
		expect(names(toggle([...unknown, { ...beyond, position: null }], 'X'))).toBe('ABXY');
	});

	it('ignores positions of items that aren’t checked', () => {
		const items = list('ABC');
		items[2].position = 0;
		expect(positionOf(items, 0)).toBe(0);
		expect(names(toggle(toggle(items, 'A'), 'A'))).toBe('ABC');
	});
});
