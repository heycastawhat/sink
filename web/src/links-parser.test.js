import { expect, test } from 'bun:test';
import { markdownLanguage } from '@codemirror/lang-markdown';
import { manyLinks } from './links-parser.js';

const plain = markdownLanguage.parser;
const ours = plain.configure(manyLinks);
const tree = (parser, text) => {
  const nodes = [];
  parser.parse(text).iterate({ enter: (n) => void nodes.push(`${n.name} ${n.from}-${n.to}`) });
  return nodes.join('\n');
};

test('links nested, broken, in images and around them parse as they did', () => {
  const pieces = ['[', ']', '![', '](u)', '[a](b)', '[[N]]', '![[p.png]]', '![i](j)', '[r][s]', '[x] ', '(', ')', '*', '**', '`', '~~', '\\', ' w ', '\n', 'https://a.nz ', 'https://a.nz/x[1]', 'www.b.nz', 'me@c.nz', '<b>', '> ', '- '];
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 20_000; i++) {
    const text = Array.from({ length: 1 + next(24) }, () => pieces[next(pieces.length)]).join('');
    if (tree(ours, text) !== tree(plain, text)) throw new Error(`differs for ${JSON.stringify(text)}`);
  }
});

test('thousands of links in a paragraph take time in step with how many there are', () => {
  for (const link of [(i) => `[n${i}](https://a.nz/${i})`, (i) => `[[n${i}]]`, (i) => `https://a.nz/${i}`, (i) => `![n${i}](${i}.png)`]) {
    const time = (n) => {
      const text = Array.from({ length: n }, (_, i) => link(i)).join(' words\n');
      return Math.min(...Array.from({ length: 5 }, () => {
        const start = performance.now();
        ours.parse(text);
        return performance.now() - start;
      }));
    };
    time(1000);
    // Sixteen times as many. When each looked at all before it, that was well over a hundred times as long.
    expect(time(16_000) / time(1000)).toBeLessThan(50);
  }
});
