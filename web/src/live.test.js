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
