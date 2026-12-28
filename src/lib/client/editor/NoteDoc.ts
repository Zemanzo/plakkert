import { getSchema } from '@tiptap/core';
import {
	DOMParser as SchemaParser,
	DOMSerializer,
	type Node as DocNode,
	type Schema
} from '@tiptap/pm/model';
import { extensions } from './Extensions';

let schema: Schema | undefined;

/** What notes can contain, without needing an editor. */
export const noteSchema = () => (schema ??= getSchema(extensions));

/**
 * Reads a note's HTML as the editor would, without creating one. It's parsed in an inert document,
 * where nothing runs or loads, and only what the editor itself accepts comes through, which matters
 * for notes shared by someone else.
 */
export function parseNoteHtml(html: string, as: Schema = noteSchema()): DocNode {
	const inert = new DOMParser().parseFromString(html, 'text/html');
	return SchemaParser.fromSchema(as).parse(inert.body);
}

/** Writes a note as HTML, the same way the editor does. */
export function writeNoteHtml(doc: DocNode) {
	const inert = document.implementation.createHTMLDocument();
	const container = inert.createElement('div');
	container.append(
		DOMSerializer.fromSchema(doc.type.schema).serializeFragment(doc.content, { document: inert })
	);
	return container.innerHTML;
}
