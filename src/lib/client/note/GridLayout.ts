// Where the browser puts notes in the grid, worked out for orders they aren't in (yet), for
// dragging them and moving them with the keyboard. All rows are the same height, and notes are
// one or more rows tall.

export interface GridPlace {
	row: number;
	column: number;
	/** How many rows tall it is. */
	rows: number;
}

export interface GridSize {
	columns: number;
	columnWidth: number;
	rowHeight: number;
	gap: number;
}

/**
 * Places notes like CSS grid does: each in the first free place after the one before, row by row.
 * Nothing is above a note's place that comes after it, so there are no gaps between notes.
 *
 * @param rows How many rows tall each note is.
 */
export function placeInGrid(rows: number[], columns: number): GridPlace[] {
	/** Down to which row each column is taken. */
	const taken = new Array<number>(columns).fill(0);
	let row = 0;
	let column = 0;
	return rows.map((height) => {
		while (taken[column] > row) {
			column++;
			if (column === columns) {
				column = 0;
				row++;
			}
		}
		taken[column] = row + height;
		return { row, column, rows: height };
	});
}

/** The index of the note at a place in the grid, or -1. */
export const findAt = (places: GridPlace[], row: number, column: number) =>
	places.findIndex(
		(place) => place.column === column && place.row <= row && row < place.row + place.rows
	);

/** How far a point, relative to the grid, is from a note's place. 0 when it's inside. */
export function distanceTo(place: GridPlace, point: { x: number; y: number }, size: GridSize) {
	const { columnWidth, rowHeight, gap } = size;
	const left = place.column * (columnWidth + gap);
	const top = place.row * (rowHeight + gap);
	const bottom = top + place.rows * (rowHeight + gap) - gap;
	const dx = Math.max(left - point.x, 0, point.x - (left + columnWidth));
	const dy = Math.max(top - point.y, 0, point.y - bottom);
	return Math.hypot(dx, dy);
}

/** Moves the item at `from` to `to`. */
export function moved<T>(items: T[], from: number, to: number) {
	const result = [...items];
	result.splice(to, 0, ...result.splice(from, 1));
	return result;
}

/**
 * Whether moving a dragged note gets its place closer to the pointer. With notes of different
 * sizes, the pointer can still be over the other note after they changed places. If that always
 * moved it, they'd keep changing places, even while the pointer doesn't move.
 */
export function movesCloser(
	rows: number[],
	from: number,
	to: number,
	point: { x: number; y: number },
	size: GridSize
) {
	// Notes of the same size take each other's exact place.
	if (rows.every((height) => height === rows[0])) return true;
	const now = placeInGrid(rows, size.columns)[from];
	const then = placeInGrid(moved(rows, from, to), size.columns)[to];
	return distanceTo(then, point, size) < distanceTo(now, point, size);
}

/** The size of the grid's columns and rows, as it's shown. */
export function readGridSize(grid: HTMLElement): GridSize {
	const style = getComputedStyle(grid);
	// Such as "350px 350px". Columns without notes are in there too.
	const columns = style.gridTemplateColumns.split(' ');
	return {
		columns: columns.length,
		columnWidth: parseFloat(columns[0]),
		rowHeight: parseFloat(style.gridAutoRows),
		gap: parseFloat(style.rowGap)
	};
}

/** How many rows tall a note's element in the grid is, from its `data-rows`. */
export const rowsOf = (slot: HTMLElement) => Number(slot.dataset.rows ?? 1);
