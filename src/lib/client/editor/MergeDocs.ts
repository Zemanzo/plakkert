import type { Mark, Node as DocNode } from '@tiptap/pm/model';
import { Fragment } from '@tiptap/pm/model';

// Merges two versions of a note's text that were both made from the same earlier one, `base`:
// `mine` and `theirs`. Lines, list items and words that only one of them changed get that change,
// and what both added is all kept. It only clashes where both changed the same words, or where a
// word was added in the middle of what the other removed.

/** Which version to keep where they clash. */
export type Side = 'mine' | 'theirs';

interface Context {
	prefer: Side;
	/** Set once something clashed, so a part of the version that isn't preferred was left out. */
	clashed: boolean;
}

/** Comparing takes the product of both lengths, so what's longer isn't compared in detail. */
const MAX_COMPARISONS = 4_000_000;
const MAX_SIMILARITY_CHECKS = 20_000;

/**
 * The longest common subsequence of two lists, as for each item of `a`, the index of the same
 * item in `b`, or -1.
 */
export function matchEqual<T>(a: readonly T[], b: readonly T[], same: (a: T, b: T) => boolean) {
	const match = new Array<number>(a.length).fill(-1);
	let start = 0;
	while (start < a.length && start < b.length && same(a[start], b[start])) {
		match[start] = start;
		start++;
	}
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && same(a[endA - 1], b[endB - 1])) match[--endA] = --endB;

	const rows = endA - start;
	const columns = endB - start;
	if (rows === 0 || columns === 0 || rows * columns > MAX_COMPARISONS) return match;
	const width = columns + 1;
	const lengths = new Uint32Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = columns - 1; j >= 0; j--) {
			lengths[i * width + j] = same(a[start + i], b[start + j])
				? lengths[(i + 1) * width + j + 1] + 1
				: Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
		}
	}
	for (let i = 0, j = 0; i < rows && j < columns;) {
		if (same(a[start + i], b[start + j])) match[start + i++] = start + j++;
		else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i++;
		else j++;
	}
	return match;
}

const wordsOf = (node: DocNode) =>
	node.textBetween(0, node.content.size, ' ', ' ').match(/\S+/g) ?? [];

/** From 0 to 1: how much of the shorter text is in the other, or 0 when they can't be the same. */
function similarity(a: DocNode, b: DocNode) {
	if (a.type !== b.type && !(a.isTextblock && b.isTextblock)) return 0;
	const wordsA = wordsOf(a);
	const wordsB = wordsOf(b);
	if (wordsA.length === 0 || wordsB.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const word of wordsA) counts.set(word, (counts.get(word) ?? 0) + 1);
	let common = 0;
	for (const word of wordsB) {
		const count = counts.get(word) ?? 0;
		if (count === 0) continue;
		counts.set(word, count - 1);
		common++;
	}
	return common / Math.min(wordsA.length, wordsB.length);
}

/**
 * For each node of `a`, the index of what became of it in `b`: the same, or changed but still
 * much alike. -1 when it's gone.
 */
export function matchNodes(a: readonly DocNode[], b: readonly DocNode[]) {
	const match = matchEqual(a, b, (x, y) => x.eq(y));
	// Between the ones that are equal, pair up those that are the most alike, in order.
	let i = 0;
	let nextB = 0;
	while (i < a.length) {
		if (match[i] !== -1) {
			nextB = match[i++] + 1;
			continue;
		}
		const startA = i;
		while (i < a.length && match[i] === -1) i++;
		const startB = nextB;
		const rows = i - startA;
		const columns = (i < a.length ? match[i] : b.length) - startB;
		if (columns === 0 || rows * columns > MAX_SIMILARITY_CHECKS) continue;

		const width = columns + 1;
		const scores = new Float64Array(rows * columns);
		const best = new Float64Array((rows + 1) * width);
		for (let r = rows - 1; r >= 0; r--) {
			for (let c = columns - 1; c >= 0; c--) {
				const score = similarity(a[startA + r], b[startB + c]);
				scores[r * columns + c] = score;
				best[r * width + c] = Math.max(
					best[(r + 1) * width + c],
					best[r * width + c + 1],
					score >= 0.5 ? score + best[(r + 1) * width + c + 1] : 0
				);
			}
		}
		for (let r = 0, c = 0; r < rows && c < columns;) {
			const score = scores[r * columns + c];
			const here = best[r * width + c];
			if (score >= 0.5 && here === score + best[(r + 1) * width + c + 1]) {
				match[startA + r++] = startB + c++;
			} else if (here === best[(r + 1) * width + c]) r++;
			else c++;
		}
	}
	return match;
}

/** What a version added before each item of the base, and at the end. */
function additions<T>(match: readonly number[], items: readonly T[]) {
	const added: T[][] = [];
	let next = 0;
	for (const index of match) {
		if (index === -1) {
			added.push([]);
			continue;
		}
		added.push(items.slice(next, index));
		next = index + 1;
	}
	added.push(items.slice(next));
	// What replaces removed items belongs where the first of them was.
	for (let i = 0; i < match.length; i++) {
		if (match[i] !== -1) continue;
		const start = i;
		while (i < match.length && match[i] === -1) i++;
		if (start !== i) [added[start], added[i]] = [[...added[start], ...added[i]], []];
	}
	return added;
}

/** A word, a space, or something else in a line, such as a line break, with its marks. */
interface Token {
	text: string | null;
	marks: readonly Mark[];
	node: DocNode;
}

function tokensOf(block: DocNode) {
	const tokens: Token[] = [];
	block.forEach((node) => {
		const parts = node.isText ? node.text!.match(/\n|[^\S\n]+|\S+/g)! : [null];
		for (const text of parts) tokens.push({ text, marks: node.marks, node });
	});
	return tokens;
}

const sameToken = (a: Token, b: Token) =>
	a.text === b.text &&
	(a.text === null
		? a.node.eq(b.node)
		: a.marks.length === b.marks.length && a.marks.every((mark, i) => mark.eq(b.marks[i])));

const isSpace = (token: Token | undefined) =>
	!token || token.text === null || /^\s+$/.test(token.text);

const sameList = (a: Token[], b: Token[]) =>
	a.length === b.length && a.every((token, i) => sameToken(token, b[i]));

/** Merges the words of a line, or null when they clash. */
function mergeTokens(base: Token[], mine: Token[], theirs: Token[]): Token[] | null {
	const matchMine = matchEqual(base, mine, sameToken);
	const matchTheirs = matchEqual(base, theirs, sameToken);
	const addedMine = additions(matchMine, mine);
	const addedTheirs = additions(matchTheirs, theirs);

	/** Whether a place is in the middle of what a version removed. */
	const isInside = (match: number[], i: number) =>
		i > 0 && i < base.length && match[i - 1] === -1 && match[i] === -1;
	/** Whether a version put something in the place of what was here. */
	const replaces = (match: number[], i: number) => i < base.length && match[i] === -1;

	const merged: Token[] = [];
	for (let i = 0; i <= base.length; i++) {
		const [ours, others] = [addedMine[i], addedTheirs[i]];
		const same = sameList(ours, others);
		if (!same) {
			if (ours.length > 0 && isInside(matchTheirs, i)) return null;
			if (others.length > 0 && isInside(matchMine, i)) return null;
			const bothAdded = ours.length > 0 && others.length > 0;
			if (bothAdded && replaces(matchMine, i) && replaces(matchTheirs, i)) return null;
		}
		merged.push(...others);
		if (!same && ours.length > 0) {
			// Words that both added in the same place shouldn't become one.
			if (others.length > 0 && !isSpace(others.at(-1)) && !isSpace(ours[0])) {
				merged.push({ ...ours[0], text: ' ', marks: [] });
			}
			merged.push(...ours);
		}
		if (i < base.length && matchMine[i] !== -1 && matchTheirs[i] !== -1) merged.push(base[i]);
	}
	return merged;
}

/** The type and attributes of a node, such as whether a checklist item is checked. */
function mergeMarkup(base: DocNode, mine: DocNode, theirs: DocNode, prefer: Side) {
	if (mine.sameMarkup(theirs) || theirs.sameMarkup(base)) return mine;
	if (mine.sameMarkup(base)) return theirs;
	return prefer === 'mine' ? mine : theirs;
}

const childrenOf = (node: DocNode) => {
	const children: DocNode[] = [];
	node.forEach((child) => children.push(child));
	return children;
};

/** Merges a node that all three versions have. */
export function mergeNode(
	base: DocNode,
	mine: DocNode,
	theirs: DocNode,
	context: Context
): DocNode {
	if (mine.eq(theirs) || theirs.eq(base)) return mine;
	if (mine.eq(base)) return theirs;
	const preferred = context.prefer === 'mine' ? mine : theirs;
	const markup = mergeMarkup(base, mine, theirs, context.prefer);

	let content: DocNode[];
	if (base.isTextblock) {
		const tokens = mergeTokens(tokensOf(base), tokensOf(mine), tokensOf(theirs));
		if (!tokens) {
			context.clashed = true;
			return preferred;
		}
		content = tokens.map(({ text, marks, node }) =>
			text === null ? node : node.type.schema.text(text, marks)
		);
	} else {
		content = mergeChildren(childrenOf(base), childrenOf(mine), childrenOf(theirs), context);
	}
	const fragment = Fragment.fromArray(content);
	// E.g. bold words in what the other version made a code block.
	if (!markup.type.validContent(fragment)) {
		context.clashed = true;
		return preferred;
	}
	return markup.type.create(markup.attrs, fragment, markup.marks);
}

function mergeChildren(
	base: DocNode[],
	mine: DocNode[],
	theirs: DocNode[],
	context: Context
): DocNode[] {
	const matchMine = matchNodes(base, mine);
	const matchTheirs = matchNodes(base, theirs);
	const addedMine = additions(matchMine, mine);
	const addedTheirs = additions(matchTheirs, theirs);

	const merged: DocNode[] = [];
	for (let i = 0; i <= base.length; i++) {
		merged.push(...addedTheirs[i]);
		// What both added is only needed once, e.g. when both checked an item, which moves it.
		const others = [...addedTheirs[i]];
		for (const node of addedMine[i]) {
			const duplicate = others.findIndex((other) => other.eq(node));
			if (duplicate === -1) merged.push(node);
			else others.splice(duplicate, 1);
		}
		if (i === base.length) break;

		const ours = matchMine[i] === -1 ? null : mine[matchMine[i]];
		const other = matchTheirs[i] === -1 ? null : theirs[matchTheirs[i]];
		if (ours && other) merged.push(mergeNode(base[i], ours, other, context));
		// Removed by one: it goes, unless the other changed it meanwhile.
		else if (ours && !ours.eq(base[i])) merged.push(ours);
		else if (other && !other.eq(base[i])) merged.push(other);
	}
	return merged;
}
