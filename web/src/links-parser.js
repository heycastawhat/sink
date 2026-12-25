import { markdownLanguage } from '@codemirror/lang-markdown';

const { inlineParsers, inlineNames } = markdownLanguage.parser;
const original = (name) => inlineParsers[inlineNames.indexOf(name)];
const [linkEnd, autolink] = [original('LinkEnd'), original('Autolink')];

/** Where the last `[` or `![` waiting for its `]` is among the paragraph's parts so far, or -1. */
function lastOpen(cx) {
  const { linkStart, imageStart } = cx.constructor;
  const { parts, noneOpen = 0 } = cx;
  for (let i = parts.length - 1; i >= noneOpen; i--) if (parts[i]?.type === linkStart || parts[i]?.type === imageStart) return i;
  cx.noneOpen = parts.length;
  return -1;
}

/** Runs one of the parser's own steps with the parts before `from` out of its sight. */
function after(from, step, cx, next, pos) {
  const { parts } = cx;
  cx.parts = parts.slice(from);
  const end = step(cx, next, pos);
  parts.length = from;
  for (const part of cx.parts) parts.push(part);
  cx.parts = parts;
  return end;
}

/**
 * For each link or address it finds, the parser goes over everything before it in the paragraph: to rule out a link
 * around it, or to look for one. In a paragraph with thousands of them that made every key lag. These remember how far
 * back that's been done.
 */
export const manyLinks = {
  parseInline: [
    {
      name: 'LinkEnd',
      parse(cx, next, pos) {
        if (next !== 93) return -1;
        const open = lastOpen(cx);
        if (open < 0) return -1;
        const isLink = cx.parts[open].type === cx.constructor.linkStart;
        const ruledOut = Math.min(open, cx.ruledOut ?? 0);
        const end = after(isLink ? ruledOut : open, linkEnd, cx, next, pos);
        if (end >= 0) cx.ruledOut = isLink ? open : ruledOut;
        return end;
      },
    },
    {
      name: 'Autolink',
      parse(cx, next, pos) {
        // Only what starts with http or www is checked for a link around it.
        if ((next !== 104 && next !== 119) || /\w/.test(cx.slice(Math.max(pos - 1, cx.offset), pos))) return autolink(cx, next, pos);
        const open = lastOpen(cx);
        return after(open < 0 ? cx.parts.length : open, autolink, cx, next, pos);
      },
    },
  ],
};
