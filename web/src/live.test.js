import { expect, test } from 'bun:test';
import { Text } from '@codemirror/state';
import { diffChanges } from './live.js';

test('a long note rewritten elsewhere is taken in without freezing the page', () => {
  let seed = 1;
  const random = (n) => (seed = (seed * 1664525 + 1013904223) >>> 0) % n;
  const words = 'the quick brown fox jumps over a lazy dog while seven boats drift past'.split(' ');
  const line = () => Array.from({ length: 12 }, () => words[random(words.length)]).join(' ');
  const prose = () => Array.from({ length: 400 }, line).join('\n');
  const [a, b] = [`${prose()}\nKept 😀 line\n${prose()}`, `${prose()}\nKept 😀 line\n${prose()}`];
  const start = performance.now();
  const changes = diffChanges(a, b);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(changes.apply(Text.of(a.split('\n'))).toString()).toBe(b);
  // A cursor in the line both have stays in it.
  expect(changes.mapPos(a.indexOf('😀 line'))).toBe(b.indexOf('😀 line'));
});

test('what was typed at the start of the text stays out of the properties when the whole note was rewritten', () => {
  const prose = (word) => Array.from({ length: 1000 }, (_, i) => `${word}${i % 7}`).join(' ') + `\n\n---\n\n${word}\n`;
  const [a, b] = [`---\ntags: [a]\n---\n${prose('old')}`, `---\ntags: [b]\n---\n${prose('new')}`];
  expect(diffChanges(a, b).mapPos(a.indexOf('old0'), -1)).toBe(b.indexOf('new0'));
});
