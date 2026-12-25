import { expect, test } from 'bun:test';
import { inlineHtml } from './util.js';

test('a backslash in inline code is shown', () => {
  expect(inlineHtml('`^\\d+\\.\\d+$`')).toBe('<code>^\\d+\\.\\d+$</code>');
  expect(inlineHtml('\\*not italic\\*')).toBe('*not italic*');
});

test('two comparisons on a line are not a highlight', () => {
  expect(inlineHtml('a == b and c == d')).toBe('a == b and c == d');
  expect(inlineHtml('==hi there==')).toBe('<mark>hi there</mark>');
});

test('a mention in brackets is not a reminder', () => {
  expect(inlineHtml('ask (@josie) today (@2026-01-02 18:00)')).toBe('ask (@josie) today');
});

test('a table cell keeps its dates, priorities and pictures', () => {
  expect(inlineHtml('📅 2026-01-02 ⏫', true)).toBe('📅 2026-01-02 ⏫');
  expect(inlineHtml('![[a.png]]', true)).toBe('<span class="ln-link">a.png</span>');
  expect(inlineHtml('[![badge](a.png)](https://example.com)', true)).toBe('<span class="ln-link">badge</span>');
  expect(inlineHtml('![[a.png]]')).toBe('');
});
