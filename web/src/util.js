// Small helpers the web app and the Android editor page share.

export const normalizeLineEndings = (text) => text.replace(/\r\n?/g, '\n');

/** Text made safe to put in HTML, attribute values included. */
export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The first `length` characters, never half an emoji: a file name holding one can't be put in an address. */
export const cut = (text, length) => text.slice(0, length).replace(/[\ud800-\udbff]$/, '');

/** The folder a vault path is in ("" at the top level). */
export const folderOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

// A backslash-escaped mark (`\*`, `\[`, `\#`) is the character itself, never formatting: it's parked in the
// private use area while the rest is read.
const hideEscapes = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, (_, c) => String.fromCharCode(0xe000 + c.charCodeAt(0)));

/**
 * Inline markdown as card HTML: links as their (link-coloured) text, embeds and Tasks fields dropped, and bold, italic, strikethrough,
 * `code`, ==highlight== and #tags kept as formatting. Escapes first, so the formatting is the only markup.
 * `whole` (a table in a note) drops nothing: an embed shows its name, and Tasks fields stay as typed.
 */
export function inlineHtml(s, whole = false) {
  const plain = hideEscapes(s)
    .replace(/!\[\[([^\]]*)\]\]|!\[([^\]]*)\]\(([^)]*)\)/g, (_, name, alt, src) => (whole ? `\u0001${name ?? (alt || src)}\u0002` : ''))
    .replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => `\u0001${b || a.replace(/#.*/, '')}\u0002`)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '\u0001$1\u0002')
    .replace(/[📅⏳🛫✅➕❌]️?\s*\d{4}-\d{2}-\d{2}|\(@\d{4}-\d{2}-\d{2}[^)]*\)|[⏫🔼🔽🔺⏬]️?|🔁️?\s*every[^📅⏳🛫✅➕❌\n]*/gu, (field) => (whole ? field : ''))
    .trim();
  // Code spans first, so nothing inside them is read as formatting.
  const code = [];
  const html = esc(plain)
    // A backslash in code is just a backslash.
    .replace(/`([^`]+)`/g, (_, c) => `\u0000${code.push(c.replace(/[\ue021-\ue07e]/g, '\\$&')) - 1}\u0000`)
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<b>${a ?? b}</b>`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)|(^|\W)_([^_\s][^_]*)_(?!\w)/g, (_, p1, a, p2, b) => `${p1 ?? p2}<i>${a ?? b}</i>`)
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/==(?=\S)([^=]*[^=\s])==/g, '<mark>$1</mark>')
    .replace(/(^|\s)(#[\p{L}_][\p{L}\p{N}_/-]*)/gu, '$1<span class="ln-tag">$2</span>')
    .replace(/\u0001([^\u0002]*)\u0002/g, '<span class="ln-link">$1</span>')
    // Left by a picture inside a link.
    .replace(/[\u0001\u0002]/g, '');
  return html
    .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${code[i]}</code>`)
    .replace(/[\ue021-\ue07e]/g, (c) => esc(String.fromCharCode(c.charCodeAt(0) - 0xe000)));
}

/** Each cell's [from, to] in a row's text: between unescaped pipes, the outer ones optional. */
export function cellSpans(text) {
  const spans = [];
  let start = text.match(/^\s*\|?/)[0].length;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '|') {
      spans.push([start, i]);
      start = i + 1;
    }
  }
  if (text.slice(start).trim() || !spans.length) spans.push([start, text.length]);
  return spans;
}

/** A markdown table row as its cells: split on unescaped pipes (outer ones optional), `\|` read as a pipe. */
export function tableCells(line) {
  return cellSpans(line).map(([a, b]) => line.slice(a, b).trim().replace(/\\\|/g, '|'));
}

/** Copies text, rejecting where there's no clipboard at all (a page on plain http) as it does when the browser refuses. */
export const copyText = async (text) => navigator.clipboard.writeText(text);

/** Keeps an open menu's last items reachable in a short window (a phone on its side): it scrolls there. */
export const fitMenu = (menu) => (menu.style.maxHeight = `${innerHeight - menu.getBoundingClientRect().top - 8}px`);

/**
 * A markdown link to another note or a PDF (`[x](../Other%20note.md#Part)`) as the target of a [[link]], and the vault
 * path it means seen from the note at `from`. Null for anything else.
 */
export function noteLink(href, from) {
  if (!/^(?![a-z][\w+.-]*:|\/\/).*?(\.(md|pdf)(#.*)?|^#.+)$/i.test(href)) return null;
  const link = decodeLink(href);
  const target = link.replace(/^(\.{0,2}\/)+/, '');
  if (!from || /^[#/]/.test(link)) return { target };
  const parts = folderOf(from).split('/').filter(Boolean);
  for (const part of link.replace(/#.*$/, '').split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return { target, path: parts.join('/') };
}

/** A link's %-escapes decoded, or the link as written when they don't decode (`50%off.png`). */
export function decodeLink(href) {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}
