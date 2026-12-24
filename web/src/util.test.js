import { expect, test } from 'bun:test';
import { inlineHtml } from './util.js';

test('a backslash in inline code is shown', () => {
  expect(inlineHtml('`^\\d+\\.\\d+$`')).toBe('<code>^\\d+\\.\\d+$</code>');
  expect(inlineHtml('\\*not italic\\*')).toBe('*not italic*');
});
