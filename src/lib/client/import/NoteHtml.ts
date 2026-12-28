/**
 * Builds note content, in the HTML the editor stores, from plain text. Shared
 * by the importers and by sharing into the app, which only bring over text and
 * checklists, not formatting.
 */

export interface ChecklistItem {
	text: string;
	checked: boolean;
}

const ESCAPED: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => ESCAPED[char]);

/** Escapes text, and makes links of the web addresses in it. */
function linkedHtml(text: string) {
	// Split by a group, so every other part is an address.
	return text
		.split(/(https?:\/\/[^\s<>"]+)/i)
		.map((part, index) => {
			if (index % 2 === 0) return escapeHtml(part);
			// Punctuation after an address isn't part of it, nor is a bracket opened before it.
			let url = part.replace(/[.,;:!?'’”]+$/, '');
			if (url.endsWith(')') && !url.includes('(')) url = url.replace(/[).,;:!?'’”]+$/, '');
			return `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>${escapeHtml(part.slice(url.length))}`;
		})
		.join('');
}

/** Every line becomes a paragraph, so blank lines stay. Blank lines at the start and end are left out. */
function paragraphs(text: string, toHtml: (line: string) => string) {
	const lines = text.replace(/\r\n?/g, '\n').split('\n');
	while (lines.length > 0 && !lines[0].trim()) lines.shift();
	while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
	return lines.map((line) => (line.trim() ? `<p>${toHtml(line)}</p>` : '<p></p>')).join('');
}

function checklist(items: ChecklistItem[]) {
	const listItems = items
		.filter((item) => item.text.trim())
		.map(
			(item) =>
				`<li data-type="taskItem" data-checked="${item.checked}"><p>${escapeHtml(item.text.trim())}</p></li>`
		);
	return listItems.length > 0 ? `<ul data-type="taskList">${listItems.join('')}</ul>` : '';
}

/**
 * Like notes made in the app, it starts with the title as a heading. Notes
 * without a title start with the text straight away. With `links`, web addresses
 * in the text become links.
 */
export function noteHtml({
	title = '',
	text = '',
	items = [],
	links = false
}: {
	title?: string;
	text?: string;
	items?: ChecklistItem[];
	links?: boolean;
}) {
	const body = paragraphs(text, links ? linkedHtml : escapeHtml) + checklist(items);
	const heading = title.trim() ? `<h1>${escapeHtml(title.trim())}</h1>` : '';
	return heading + (body || '<p></p>');
}
