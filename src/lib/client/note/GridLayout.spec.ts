import { describe, expect, it } from 'vitest';
import { distanceTo, findAt, moved, movesCloser, placeInGrid } from './GridLayout';

const size = (columns: number) => ({ columns, columnWidth: 350, rowHeight: 250, gap: 8 });

describe('placing notes in the grid', () => {
	it('goes around taller notes, row by row', () => {
		const places = placeInGrid([1, 2, 1, 1, 1], 3);
		expect(places.map(({ row, column }) => [row, column])).toEqual([
			[0, 0],
			[0, 1],
			[0, 2],
			[1, 0],
			[1, 2]
		]);
		// The tall one is in both rows.
		expect(findAt(places, 1, 1)).toBe(1);
		expect(findAt(places, 2, 1)).toBe(-1);
	});

	it('leaves no gaps above notes, in any order', () => {
		for (const columns of [1, 2, 3, 4]) {
			for (let sizes = 0; sizes < 2 ** 8; sizes++) {
				const rows = Array.from({ length: 8 }, (_, i) => ((sizes >> i) & 1) + 1);
				const places = placeInGrid(rows, columns);
				places.forEach((place, i) => {
					if (place.row === 0) return;
					// And the one above comes first, so moving a note up always moves it forward.
					const above = findAt(places, place.row - 1, place.column);
					expect(above).toBeGreaterThanOrEqual(0);
					expect(above).toBeLessThan(i);
				});
			}
		}
	});
});

it('measures how far a point is from a place', () => {
	const tall = { row: 1, column: 1, rows: 2 };
	expect(distanceTo(tall, { x: 400, y: 760 }, size(2))).toBe(0);
	expect(distanceTo(tall, { x: 400, y: 248 }, size(2))).toBe(10);
	expect(distanceTo(tall, { x: 354, y: 769 }, size(2))).toBe(5);
});

describe('dragging a note', () => {
	it('over a taller one changes their places halfway, both ways', () => {
		// One column: the small note takes 0–250 above the tall one, or 516–766 below it.
		const at = (y: number) => ({ x: 100, y });
		expect(movesCloser([1, 2], 0, 1, at(270), size(1))).toBe(false);
		expect(movesCloser([1, 2], 0, 1, at(384), size(1))).toBe(true);
		expect(movesCloser([2, 1], 1, 0, at(384), size(1))).toBe(false);
		expect(movesCloser([2, 1], 1, 0, at(382), size(1))).toBe(true);
	});

	it('over one of the same size always changes their places', () => {
		expect(movesCloser([1, 1], 0, 1, { x: 100, y: 2000 }, size(1))).toBe(true);
	});

	it('never keeps changing places while the pointer stays where it is', () => {
		const keepsMoving: string[] = [];
		for (const columns of [1, 2, 3]) {
			for (let sizes = 0; sizes < 2 ** 5; sizes++) {
				const rows = Array.from({ length: 5 }, (_, i) => ((sizes >> i) & 1) + 1);
				for (let dragged = 0; dragged < rows.length; dragged++) {
					for (let x = 10; x < columns * 358; x += 110) {
						for (let y = 10; y < 1400; y += 60) {
							let [now, at, moves] = [rows, dragged, 0];
							// As on every frame: over a note, or past the last one, in which case it's that one.
							for (;;) {
								const places = placeInGrid(now, columns);
								const point = { x, y };
								let to = places.findIndex((place) => distanceTo(place, point, size(columns)) === 0);
								if (to === -1) to = now.length - 1;
								if (to === at || !movesCloser(now, at, to, point, size(columns))) break;
								now = moved(now, at, to);
								at = to;
								if (++moves > 20) {
									keepsMoving.push(`${columns} columns, ${rows}, ${dragged} at ${x}, ${y}`);
									break;
								}
							}
						}
					}
				}
			}
		}
		expect(keepsMoving).toEqual([]);
	});
});
