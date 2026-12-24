import { expect, test } from 'bun:test';
import { tableFromTsv } from './table-edit.js';

test("tab-indented lines aren't spreadsheet cells", () => {
  expect(tableFromTsv('\t- one\n\t- two')).toBeNull();
  expect(tableFromTsv('\tfoo();\n\tbar();\n')).toBeNull();
  expect(tableFromTsv('a\tb\n1\t2')).toContain('| a');
});
