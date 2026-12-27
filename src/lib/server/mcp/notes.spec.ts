import { describe, expect, it, vi } from 'vitest';
import { colorName, htmlToMarkdown, MCP_COLORS } from './notes';

// What this imports opens the database: an empty one in memory, not the one on disk.
vi.mock('$app/env', () => ({ building: true }));
vi.mock('$app/env/private', () => ({ DATABASE_URL: ':memory:' }));

describe('notes as Markdown', () => {
	it('converts what the editor writes', () => {
		expect(
			htmlToMarkdown(
				'<h1>Groceries</h1><p>For <strong>Sunday</strong></p>' +
					'<ul data-type="taskList">' +
					'<li data-checked="true" data-type="taskItem"><label><input type="checkbox" checked><span></span></label><div><p>Milk</p></div></li>' +
					'<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>Eggs</p></div></li>' +
					'</ul><pre><code class="language-js">let a = 1;</code></pre>'
			)
		).toBe('# Groceries\n\nFor **Sunday**\n\n- [x] Milk\n- [ ] Eggs\n\n```js\nlet a = 1;\n```');
	});

	it('names colors as the app does', () => {
		expect(colorName('red')).toBe('red');
		// Stored as "blue" by earlier versions, but shown as teal; "sky" is the blue.
		expect(colorName('blue')).toBe('teal');
		expect(colorName('sky')).toBe('blue');
		expect(colorName(undefined)).toBe('yellow');
		expect(colorName('nonsense')).toBe('yellow');
		expect(MCP_COLORS).toContain('teal');
	});

	it('leaves out scripts and images', () => {
		expect(htmlToMarkdown('<p>Hi</p><script>alert(1)</script>')).toBe('Hi');
		expect(htmlToMarkdown('<p>Hi <img src="https://example.com/a.png" alt="A"></p>')).toBe('Hi');
	});
});
