// Markdown editor shared by the web app and the Android note screen.
// CodeMirror edits the raw text (files are the truth, and Obsidian edits them too), with Obsidian-style live preview:
// markup hides on lines the cursor isn't on, checkboxes tick, `![[images]]` show, `[[links]]` open.

import { EditorSelection, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Text, Transaction } from '@codemirror/state';
import {
  EditorView,
  Decoration,
  ViewPlugin,
  WidgetType,
  keymap,
  placeholder as placeholderExt,
} from '@codemirror/view';
import { defaultKeymap, history, historyField, historyKeymap, indentLess, indentMore, indentWithTab, redo, undo } from '@codemirror/commands';
import { syntaxTree, syntaxHighlighting, HighlightStyle, indentOnInput, indentUnit } from '@codemirror/language';
import { insertNewlineContinueMarkupCommand, markdown, markdownLanguage, markdownKeymap } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { autocompletion, closeBrackets, closeBracketsKeymap, acceptCompletion } from '@codemirror/autocomplete';
import { tags as t } from '@lezer/highlight';
import './editor.css';
import { buzz } from './haptics.js';
import { manyLinks } from './links-parser.js';
import { pasteHtmlImage } from './paste-image.js';
import { inlineHtml, noteLink, tableCells } from './util.js';
import { registry } from './plugin-api.js';
import { activeCell, bindTable, nextCell, prevCell, tableEditing, tableEnter, tableNode, typedRow, unfinished } from './table-edit.js';

const highlight = HighlightStyle.define([
  { tag: t.heading1, class: 'cm-h1' },
  { tag: t.heading2, class: 'cm-h2' },
  { tag: t.heading3, class: 'cm-h3' },
  { tag: t.heading4, class: 'cm-h4' },
  { tag: t.heading5, class: 'cm-h5' },
  { tag: t.heading6, class: 'cm-h6' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.link, class: 'cm-link' },
  { tag: t.url, class: 'cm-url' },
  { tag: t.monospace, class: 'cm-mono' },
  { tag: [t.processingInstruction, t.meta], class: 'cm-meta' },
  { tag: t.contentSeparator, class: 'cm-meta' },
  // Tokens inside fenced code; editor.css colours them only within .cm-codeblock, so markdown's own uses of these
  // tags (link titles are strings, for one) keep the text colour.
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], class: 'cm-code-keyword' },
  { tag: [t.string, t.special(t.string), t.regexp], class: 'cm-code-string' },
  { tag: [t.number, t.bool, t.null, t.atom], class: 'cm-code-number' },
  { tag: [t.comment, t.lineComment, t.blockComment], class: 'cm-code-comment' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.function(t.variableName))], class: 'cm-code-function' },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], class: 'cm-code-type' },
  { tag: [t.propertyName, t.attributeName], class: 'cm-code-property' },
]);

// Syntax nodes whose characters are markup, hidden when the cursor is elsewhere.
const HIDE = new Set(['HeaderMark', 'EmphasisMark', 'StrikethroughMark', 'CodeMark', 'QuoteMark']);

class CheckboxWidget extends WidgetType {
  constructor(checked) {
    super();
    this.checked = checked;
  }
  eq(other) {
    return other.checked === this.checked;
  }
  toDOM() {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cm-task';
    box.checked = this.checked;
    box.setAttribute('aria-label', this.checked ? 'Done' : 'To do');
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-bullet';
    s.textContent = '•';
    return s;
  }
}

class ImageWidget extends WidgetType {
  /** `href`: where a picture inside a link (`[![](a.png)](url)`) goes when clicked. */
  constructor(src, alt, href) {
    super();
    this.src = src;
    this.alt = alt;
    this.href = href;
  }
  eq(other) {
    return other.src === this.src && other.href === this.href;
  }
  ignoreEvent() {
    return !this.href;
  }
  toDOM() {
    const wrap = document.createElement('span');
    wrap.className = 'cm-embed';
    if (this.href) {
      wrap.classList.add('cm-link-text');
      wrap.dataset.href = this.href;
    }
    const img = document.createElement('img');
    img.alt = this.alt;
    img.loading = 'lazy';
    img.onerror = () => wrap.classList.add('broken');
    // A promise when the image has to be fetched with a token first (the browser extension, which has no cookie).
    if (typeof this.src === 'string') img.src = this.src;
    else this.src.then((url) => (img.src = url), img.onerror);
    wrap.append(img);
    return wrap;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const hr = document.createElement('span');
    hr.className = 'cm-hr';
    return hr;
  }
}

const FIELD_LABELS = { '📅': 'Due', '⏳': 'Scheduled', '🛫': 'Starts', '✅': 'Done', '❌': 'Cancelled', '➕': 'Created' };
const PRIORITY_LABELS = { '🔺': 'Highest', '⏫': 'High', '🔼': 'Medium', '🔽': 'Low', '⏬': 'Lowest' };

const shortDate = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(y === new Date().getFullYear() ? {} : { year: 'numeric' }) });
};

/** A Tasks field (`📅 2026-11-02`, `⏫`, `🔁 every week`, `(@2026-11-02 18:00)`) in words, for the chip shown in its place. */
function fieldLabel(field, due) {
  const reminder = /^\(@(\S+)(?:[ T](\S+))?\)$/.exec(field);
  if (reminder) return ['Remind', reminder[1] === due && reminder[2] ? null : shortDate(reminder[1]), reminder[2]].filter(Boolean).join(' ');
  const mark = [...field][0];
  if (PRIORITY_LABELS[mark]) return PRIORITY_LABELS[mark];
  if (mark === '🔁') return field.replace(/^🔁\uFE0F?\s*/u, '').trim().replace(/^./, (c) => c.toUpperCase());
  return `${FIELD_LABELS[mark]} ${shortDate(/\d{4}-\d{2}-\d{2}/.exec(field)[0])}`;
}

class TaskFieldWidget extends WidgetType {
  constructor(label) {
    super();
    this.label = label;
  }
  eq(other) {
    return other.label === this.label;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-taskfield cm-taskchip';
    s.textContent = this.label;
    return s;
  }
}

const CALLOUT_ICONS = {
  note: 'edit', info: 'info', tip: 'lightbulb', hint: 'lightbulb', important: 'priority_high', success: 'check_circle',
  check: 'check_circle', done: 'check_circle', question: 'help', help: 'help', faq: 'help', warning: 'warning',
  caution: 'warning', attention: 'warning', failure: 'cancel', fail: 'cancel', missing: 'cancel', danger: 'bolt',
  error: 'bolt', bug: 'bug_report', example: 'list', quote: 'format_quote', cite: 'format_quote', abstract: 'summarize',
  summary: 'summarize', tldr: 'summarize', todo: 'check_box',
};

class CalloutLabel extends WidgetType {
  constructor(type, title) {
    super();
    this.type = type;
    this.title = title;
  }
  eq(other) {
    return other.type === this.type && other.title === this.title;
  }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-callout-label';
    s.textContent = this.title;
    return s;
  }
}

/** Obsidian's Properties block: frontmatter shown as a small table until the cursor goes into it. */
class PropertiesWidget extends WidgetType {
  constructor(yaml) {
    super();
    this.yaml = yaml;
  }
  eq(other) {
    return other.yaml === this.yaml;
  }
  toDOM() {
    const box = document.createElement('div');
    box.className = 'cm-properties';
    const rows = [];
    for (const line of this.yaml.split('\n')) {
      // A list's items may sit at the same indent as its key, and a key may have spaces or any script's letters.
      const item = /^\s*-\s+(.*)$/.exec(line);
      const kv = /^([^\s#:][^:]*):\s*(.*)$/.exec(line);
      if (item && rows.length) rows[rows.length - 1][1].push(item[1]);
      else if (kv) rows.push([kv[1], kv[2] ? [kv[2]] : []]);
    }
    // The app shows these itself (the note's colour, the pin), so they'd only be noise here; they stay in the YAML.
    const shown = rows.filter(([key]) => key !== 'color' && key !== 'pinned');
    for (const [key, values] of shown) {
      const row = document.createElement('div');
      row.className = 'cm-prop';
      const k = document.createElement('span');
      k.className = 'cm-prop-key';
      k.textContent = key;
      const v = document.createElement('span');
      v.className = 'cm-prop-value';
      const list = values.length === 1 && /^\[.*\]$/.test(values[0]) ? values[0].slice(1, -1).split(',') : values;
      if (key === 'tags' || key === 'aliases' || list.length > 1) {
        for (const item of list.map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)) {
          const pill = document.createElement('span');
          pill.className = 'cm-prop-pill';
          pill.textContent = item;
          v.append(pill);
        }
      } else v.textContent = (list[0] ?? '').replace(/^["']|["']$/g, '');
      row.append(k, v);
      box.append(row);
    }
    if (!rows.length) box.textContent = 'Properties';
    else if (!shown.length) box.hidden = true;
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

// Block widgets have to come from a state field, not a view plugin.
const properties = StateField.define({
  create: (state) => propertiesDeco(state),
  update: (deco, tr) => (tr.docChanged || tr.selection ? propertiesDeco(tr.state) : deco),
  provide: (f) => EditorView.decorations.from(f),
});

function propertiesDeco(state) {
  const end = frontmatterEnd(state);
  if (!end) return Decoration.none;
  // Editing inside it: show the raw YAML.
  if (state.selection.ranges.some((r) => r.from <= end)) return Decoration.none;
  const yaml = state.sliceDoc(state.doc.line(1).to + 1, state.doc.lineAt(end).from - 1);
  return Decoration.set([Decoration.replace({ widget: new PropertiesWidget(yaml), block: true }).range(0, end)]);
}

/** A code block a plugin renders (```mermaid, ```math…), shown in place of the fenced text while the cursor is away. */
class PluginBlockWidget extends WidgetType {
  constructor(lang, source) {
    super();
    this.lang = lang;
    this.source = source;
  }
  eq(other) {
    return other.lang === this.lang && other.source === this.source;
  }
  toDOM() {
    const el = document.createElement('div');
    el.className = `cm-plugin-block cm-plugin-${this.lang}`;
    el.title = 'Click to edit';
    const entry = registry.codeBlocks.get(this.lang);
    const dark = document.documentElement.dataset.theme === 'dark' || !!document.querySelector('m3e-theme[scheme="dark"]') ||
      (!document.querySelector('m3e-theme[scheme="light"]') && matchMedia('(prefers-color-scheme: dark)').matches);
    const fail = (err) => {
      el.classList.add('cm-plugin-error');
      el.textContent = `${this.lang}: ${err?.message ?? err}`;
    };
    try {
      Promise.resolve(entry?.render(this.source, el, { dark })).catch(fail);
    } catch (err) {
      fail(err);
    }
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

function pluginBlocksDeco(state) {
  if (!registry.codeBlocks.size) return Decoration.none;
  const ranges = [];
  // Read-only (a shared note): nothing is being edited, so everything renders.
  const sel = state.readOnly ? [] : state.selection.ranges;
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'FencedCode') return;
      let lang = '';
      // One piece per line inside a list or quote, whose indent or "> " isn't part of the code.
      let source = '';
      const c = node.node.cursor();
      if (c.firstChild()) {
        do {
          if (c.name === 'CodeInfo') lang = state.sliceDoc(c.from, c.to).trim().toLowerCase();
          if (c.name === 'CodeText') source += state.sliceDoc(c.from, c.to);
        } while (c.nextSibling());
      }
      if (!registry.codeBlocks.has(lang)) return false;
      const from = state.doc.lineAt(node.from).from;
      const to = state.doc.lineAt(node.to).to;
      // Editing inside it (or right at its edges): show the source.
      if (sel.some((r) => r.to >= from && r.from <= to)) return false;
      ranges.push(Decoration.replace({ widget: new PluginBlockWidget(lang, source), block: true }).range(from, to));
      return false;
    },
  });
  return Decoration.set(ranges);
}

// Block widgets have to come from a state field; the parse tree growing in the background also refreshes it.
const pluginBlocks = StateField.define({
  create: (state) => pluginBlocksDeco(state),
  update: (deco, tr) =>
    tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? pluginBlocksDeco(tr.state) : deco,
  provide: (f) => EditorView.decorations.from(f),
});

/** Keep the browser's cell editor (including its selection and IME composition) alive across its own writes. */
class TableWidget extends WidgetType {
  constructor(source, active) {
    super();
    this.source = source;
    this.active = active;
  }
  eq(other) {
    return other.source === this.source && other.active === this.active;
  }
  updateDOM(wrap, view, old) {
    return this.active && this.active === old.active && wrap.pendingSource === this.source;
  }
  toDOM(view) {
    const [head, delim, ...rows] = this.source.split('\n').filter((l) => l.trim());
    const align = tableCells(delim ?? '').map((d) => (/^:-+:$/.test(d) ? 'center' : /^-+:$/.test(d) ? 'right' : ''));
    const cell = (tag, text, i) => `<${tag}${align[i] ? ` style="text-align:${align[i]}"` : ''}>${inlineHtml(text, true)}</${tag}>`;
    const width = tableCells(head).length;
    const pad = (cells) => [...cells, ...Array(Math.max(0, width - cells.length)).fill('')].slice(0, width);
    const wrap = document.createElement('div');
    wrap.className = 'cm-table';
    if (!view.state.readOnly) wrap.title = 'Click to edit';
    wrap.innerHTML = `<table><thead><tr>${pad(tableCells(head)).map((c, i) => cell('th', c, i)).join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${pad(tableCells(r)).map((c, i) => cell('td', c, i)).join('')}</tr>`)
      .join('')}</tbody></table>`;
    if (!view.state.readOnly) bindTable(view, wrap, this.active, head, rows);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

const tableLine = Decoration.line({ class: 'cm-table-source' });

function tablesDeco(state) {
  const ranges = [];
  // Read-only (a shared note): nothing is being edited, so everything renders.
  const sel = state.readOnly ? [] : state.selection.ranges;
  syntaxTree(state).iterate({
    enter(node) {
      // A table in a quote or callout stays as text: its lines start with "> ", which isn't part of the table.
      if (node.name === 'Blockquote') return false;
      if (node.name !== 'Table') return;
      const from = state.doc.lineAt(node.from).from;
      // So does one that starts after a list's bullet (`- | a | b |`): the widget would swallow the bullet as a cell.
      if (state.sliceDoc(from, node.from).trim()) return false;
      const to = state.doc.lineAt(node.to).to;
      const active = sel.some((r) => r.head >= from && r.head <= to) && state.field(activeCell);
      const typing = sel.some((r) => r.head === to) && (state.field(typedRow) != null || unfinished(state, to));
      if (active || !(typing || sel.some((r) => r.to >= from && r.from < to))) {
        // At the very end of the note an empty line stays under it: without one the caret has nowhere to be, and what's
        // typed is lost.
        const inclusiveEnd = state.readOnly || to < state.doc.length;
        ranges.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(from, to), active), block: true, inclusiveEnd }).range(from, to));
      } else {
        // Being edited: monospace, so the columns table-edit.js pads line up.
        for (let n = state.doc.lineAt(from).number; n <= state.doc.lineAt(to).number; n++) ranges.push(tableLine.range(state.doc.line(n).from));
      }
      return false;
    },
  });
  return Decoration.set(ranges);
}

// Same as plugin blocks: a state field, refreshed as the parse tree grows.
const tables = StateField.define({
  create: (state) => tablesDeco(state),
  update: (deco, tr) => (tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? tablesDeco(tr.state) : deco),
  provide: (f) => EditorView.decorations.from(f),
});

const EMBED_DEPTH = 2;

/** The lines from a `# heading` (any level, matched case-insensitively) up to the next heading as high or higher. */
function headingSection(text, heading) {
  const lines = text.split('\n');
  const want = heading.trim().toLowerCase();
  let fence = null;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    // A fence closes only with a run of its own character at least as long as the one that opened it.
    const f = /^\s*(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (f && !fence) fence = f;
    else if (f && f[0] === fence[0] && f.length >= fence.length && /^\s*[`~]+\s*$/.test(lines[i])) fence = null;
    const m = !fence && !f && /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(lines[i]);
    if (!m) continue;
    if (start < 0 && m[2].toLowerCase() === want) [start, level] = [i, m[1].length];
    else if (start >= 0 && m[1].length <= level) return lines.slice(start, i).join('\n');
  }
  return start < 0 ? null : lines.slice(start).join('\n');
}

/**
 * `![[Note]]` / `![[Note#Heading]]` on a line of its own: the other note's text, read-only, under its title (which
 * opens it). `opts.loadEmbed(target)` fetches `{ path, title, content }`; pages without one (share links) show only
 * the title. The embedded note is another read-only editor, so it renders the same way, embeds included, down to
 * EMBED_DEPTH and never back into a note above it.
 */
class NoteEmbedWidget extends WidgetType {
  constructor(target, opts) {
    super();
    this.target = target;
    this.opts = opts;
    this.gen = opts.embedGen;
  }
  eq(other) {
    return other.target === this.target && other.gen === this.gen;
  }
  toDOM(view) {
    const { opts, target } = this;
    const [name, ...rest] = target.split('#');
    const heading = rest.filter(Boolean).pop();
    const wrap = document.createElement('div');
    wrap.className = 'cm-note-embed';
    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'cm-note-embed-title';
    title.textContent = heading ? `${name} › ${heading}` : name;
    // Nowhere to go on a share link's page: a name, not a link.
    title.disabled = !opts.loadEmbed;
    title.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts.onOpenLink?.(target, { newTab: e.shiftKey });
    });
    wrap.append(title);
    // Like a table: a click on the block (not a link in it) edits the `![[…]]` line.
    wrap.addEventListener('mousedown', (e) => {
      if (e.defaultPrevented || view.state.readOnly) return;
      e.preventDefault();
      view.dispatch({ selection: { anchor: view.state.doc.lineAt(view.posAtDOM(wrap)).to } });
      view.focus();
    });
    const depth = opts.embedDepth ?? 0;
    const trail = opts.embedTrail ?? (opts.path ? [opts.path] : []);
    if (!opts.loadEmbed || depth >= EMBED_DEPTH) return wrap;
    const body = document.createElement('div');
    body.className = 'cm-note-embed-body';
    body.textContent = 'Loading…';
    wrap.append(body);
    const cache = opts.embedCache;
    if (!cache.has(name)) {
      const load = Promise.resolve(opts.loadEmbed(name)).catch(() => {
        // Not kept, so the next time the embed is drawn tries again.
        cache.delete(name);
        return null;
      });
      cache.set(name, load);
    }
    cache.get(name).then((note) => {
      // Scrolled away, edited into source or the note closed while it loaded.
      if (wrap.destroyed) return;
      body.textContent = '';
      if (note) title.textContent = heading ? `${note.title} › ${heading}` : note.title;
      // A board, or a note already showing above this one (it would embed itself forever): just the title.
      if (note && (/\.excalidraw\.md$/i.test(note.path) || trail.includes(note.path))) return body.remove();
      const text = note && note.content.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
      const shown = text != null && heading ? headingSection(text, heading) : text;
      if (shown == null) {
        wrap.classList.add('missing');
        body.textContent = note ? `No “${heading}” heading` : 'Note not found';
        return;
      }
      body.editor = createEditor({
        parent: body,
        doc: shown.trim(),
        readOnly: true,
        onOpenLink: opts.onOpenLink,
        resolveEmbed: note.resolveEmbed ?? opts.resolveEmbed,
        resolveImage: note.resolveImage ?? opts.resolveImage,
        loadEmbed: opts.loadEmbed,
        embedCache: cache,
        embedDepth: depth + 1,
        embedTrail: [...trail, note.path],
        path: note.path,
      });
      view.requestMeasure();
    });
    return wrap;
  }
  destroy(dom) {
    dom.destroyed = true;
    dom.querySelector(':scope > .cm-note-embed-body')?.editor?.destroy();
  }
}

function noteEmbedsDeco(state, opts) {
  const ranges = [];
  const sel = state.readOnly ? [] : state.selection.ranges;
  let next = 0;
  for (const text of state.doc.iterLines()) {
    const at = next;
    next += text.length + 1;
    if (!text.includes('![[')) continue;
    const line = state.doc.lineAt(at);
    const m = /^\s*!\[\[([^\]\n|]+)(?:\|[^\]\n]*)?\]\]\s*$/.exec(line.text);
    const target = m?.[1].trim();
    if (!target || IMAGE_EXT.test(target) || line.from < frontmatterEnd(state) || inCode(state, line.from + line.text.indexOf('!'))) continue;
    if (sel.some((r) => r.to >= line.from && r.from <= line.to)) continue;
    ranges.push(Decoration.replace({ widget: new NoteEmbedWidget(target, opts), block: true }).range(line.from, line.to));
  }
  return Decoration.set(ranges);
}

const redrawEmbeds = StateEffect.define();

// Words of the search the note was opened from, lit up in the text (a word that starts with one, as the search matches).
const setHits = StateEffect.define();
const searchHits = (initial) => {
  const hit = Decoration.mark({ class: 'cm-search-hit' });
  const terms = StateField.define({
    create: () => initial,
    update: (value, tr) => tr.effects.reduce((v, e) => (e.is(setHits) ? e.value : v), value),
  });
  const build = (view) => {
    const list = view.state.field(terms);
    const builder = new RangeSetBuilder();
    if (!list.length) return builder.finish();
    for (const { from, to } of view.visibleRanges) {
      const start = view.state.doc.lineAt(from).from;
      const text = view.state.sliceDoc(start, view.state.doc.lineAt(to).to);
      for (const m of text.matchAll(/[\p{L}\p{N}]+/gu)) {
        const word = m[0].toLowerCase();
        if (list.some((t) => word.startsWith(t))) builder.add(start + m.index, start + m.index + m[0].length, hit);
      }
    }
    return builder.finish();
  };
  return [
    terms,
    ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.decorations = build(view);
        }
        update(u) {
          if (u.docChanged || u.viewportChanged || u.transactions.some((t) => t.effects.some((e) => e.is(setHits)))) this.decorations = build(u.view);
        }
      },
      { decorations: (v) => v.decorations },
    ),
  ];
};

// One fetch per note for the whole page (`opts.embedCache`), embeds within embeds included. `redrawEmbeds` draws
// every embed again, from the cache as it is then.
function noteEmbeds(opts) {
  const o = { ...opts, embedGen: 0 };
  return StateField.define({
    create: (state) => noteEmbedsDeco(state, o),
    update: (deco, tr) => {
      const redraw = tr.effects.some((e) => e.is(redrawEmbeds));
      if (redraw) o.embedGen++;
      return redraw || tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? noteEmbedsDeco(tr.state, o) : deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

/** Slash commands that are part of the editor, not a plugin. */
const CORE_COMMANDS = [
  {
    id: 'template',
    name: 'Insert a template',
    icon: 'note_stack',
    // The app picks it (opts.pickTemplate); pages without templates (a shared note) skip it.
    available: (opts) => !!opts.pickTemplate,
    run: async (ctx, opts) => {
      const text = await opts.pickTemplate();
      if (text) ctx.insert(text);
    },
  },
  {
    id: 'table',
    name: 'Table',
    icon: 'table',
    // On its own line, with a blank line before it so markdown reads it as a table, caret in the first header.
    run: (ctx) => {
      const { state } = ctx.view;
      const at = state.selection.main.head;
      const line = state.doc.lineAt(at);
      const before = line.text.trim() ? '\n\n' : line.number > 1 && state.doc.line(line.number - 1).text.trim() ? '\n' : '';
      const table = '| Column | Column |\n| ------ | ------ |\n|        |        |\n';
      const from = line.text.trim() ? line.to : at;
      ctx.view.dispatch({ changes: { from, insert: before + table }, selection: { anchor: from + before.length + 2, head: from + before.length + 8 } });
      ctx.view.focus();
    },
  },
];

// ---------- formatting (the phone's bar above the keyboard) ----------

// What a line starts with: its indent, then a heading, task, bullet, numbered item or quote marker.
const LINE_START = /^(\s*)(#{1,6} |[-*+] \[[^\]]\] |[-*+] |\d+[.)] |> )?/;
const LINE_KINDS = {
  h1: () => '# ',
  h2: () => '## ',
  h3: () => '### ',
  task: () => '- [ ] ',
  bullet: () => '- ',
  numbered: (i) => `${i + 1}. `,
  quote: () => '> ',
};
const kindOf = (marker = '') =>
  /^#{1,3} $/.test(marker) ? `h${marker.length - 1}`
  : /^[-*+] \[/.test(marker) ? 'task'
  : /^[-*+] $/.test(marker) ? 'bullet'
  : /^\d/.test(marker) ? 'numbered'
  : marker === '> ' ? 'quote'
  : null;

/** Makes every selected line a heading, task, list item or quote; again on lines already that kind takes it off. */
function formatLines(view, kind) {
  const { state } = view;
  const lines = [];
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) {
      if (!lines.includes(n)) lines.push(n);
    }
  }
  const off = lines.every((n) => kindOf(state.doc.line(n).text.match(LINE_START)[2]) === kind);
  const changes = lines.map((n, i) => {
    const line = state.doc.line(n);
    const [whole, indent] = line.text.match(LINE_START);
    return { from: line.from + indent.length, to: line.from + whole.length, insert: off ? '' : LINE_KINDS[kind](i) };
  });
  // A caret at the start of the line goes after the new marker, ready to type.
  const selection = state.selection.map(state.changes(changes), 1);
  view.dispatch(state.update({ changes, selection, scrollIntoView: true, userEvent: 'input.format' }));
}

/** Wraps the selection in a mark (bold, italic, …) or takes it off; with nothing selected the caret goes in between. */
function wrapSelection(view, open, close = open) {
  const { state } = view;
  const tr = state.changeByRange((r) => {
    const before = state.sliceDoc(r.from - open.length, r.from);
    const after = state.sliceDoc(r.to, r.to + close.length);
    // `**bold**` has a `*` on each side too, but isn't italic.
    const bold = open === '*' && /(^|[^*])\*\*$/.test(state.sliceDoc(Math.max(0, r.from - 3), r.from)) && /^\*\*(?!\*)/.test(state.sliceDoc(r.to, r.to + 3));
    if (before === open && after === close && !bold) {
      return {
        changes: [{ from: r.from - open.length, to: r.from }, { from: r.to, to: r.to + close.length }],
        range: EditorSelection.range(r.from - open.length, r.to - open.length),
      };
    }
    return {
      changes: [{ from: r.from, insert: open }, { from: r.to, insert: close }],
      range: EditorSelection.range(r.from + open.length, r.to + open.length),
    };
  });
  view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.format' }));
}

const CELL_MARKS = { bold: ['**', '**'], italic: ['*', '*'], strike: ['~~', '~~'], code: ['`', '`'], link: ['[[', ']]'] };

const FORMATS = {
  bold: (v) => wrapSelection(v, '**'),
  italic: (v) => wrapSelection(v, '*'),
  strike: (v) => wrapSelection(v, '~~'),
  code: (v) => wrapSelection(v, '`'),
  link: (v) => wrapSelection(v, '[[', ']]'),
  indent: (v) => indentMore(v),
  outdent: (v) => indentLess(v),
  undo: (v) => undo(v),
  redo: (v) => redo(v),
};

// Typing "[] " for a todo, as people do, makes it a real one ("- [ ] "), which the todo list and checkboxes need.
const looseTask = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== ' ') return false;
  const line = view.state.doc.lineAt(from);
  const m = line.text.slice(0, from - line.from).match(/^(\s*)(?:[-*+] )?\[\]$/);
  if (!m) return false;
  const start = line.from + m[1].length;
  view.dispatch({ changes: { from: start, to, insert: '- [ ] ' }, selection: { anchor: start + 6 }, userEvent: 'input.type' });
  return true;
});

/** What an empty note shows: a title line (see titleFirst below) and a hint for the rest. */
function newNoteHint() {
  const el = document.createElement('span');
  el.innerHTML = '<span class="cm-hint-title">Title</span><span>Start writing, or type / for commands</span>';
  return el;
}

// A note's first line is its title: typing into an empty note starts a heading, unless what's typed starts
// other markup (a list, quote, table, embed, slash command…).
const TITLE_START = /^[^\s#\-*+>|`!\[/%=<~_\d]/u;
const titleFirst = [
  EditorState.transactionFilter.of((tr) => {
    if (tr.startState.doc.length || !tr.isUserEvent('input.type') || !TITLE_START.test(tr.newDoc.sliceString(0, 1))) return tr;
    return [tr, { changes: { from: 0, insert: '# ' }, sequential: true }];
  }),
  // Before an input method's first letter lands: moving the text it's composing would leave that letter in twice.
  EditorView.domEventHandlers({
    beforeinput(e, view) {
      if (e.inputType !== 'insertCompositionText' || view.state.doc.length || view.state.readOnly || !TITLE_START.test(e.data ?? '')) return;
      view.dispatch({ changes: { from: 0, insert: '# ' }, selection: { anchor: 2 }, userEvent: 'input' });
    },
  }),
];

/** Enter after a new note's title leaves a blank line under it, the gap a saved note shows between title and text. */
function enterAfterTitle(view) {
  const { doc, selection } = view.state;
  const { head, empty } = selection.main;
  if (doc.lines !== 1 || !empty || head !== doc.length || !/^#\s+\S/.test(doc.line(1).text)) return false;
  view.dispatch({ changes: { from: head, insert: '\n\n' }, selection: { anchor: head + 2 }, userEvent: 'input', scrollIntoView: true });
  return true;
}

/** A slash command's icon in the menu, on pages that have the icon set (the app; not a shared note's page). */
function commandIcon(completion) {
  if (!completion.icon || !customElements.get('m3e-icon')) return null;
  const el = document.createElement('m3e-icon');
  el.setAttribute('name', completion.icon);
  el.className = 'cm-completionIcon-sink';
  return el;
}

/** What a slash command gets to work with. */
function commandContext(view, opts) {
  return {
    view,
    note: opts.note?.() ?? null,
    /** Inserts text at the cursor (on its own line if it starts with a block like ``` or - [ ]). */
    insert(text) {
      const at = view.state.selection.main.head;
      const line = view.state.doc.lineAt(at);
      if (/^(```|~~~|- )/.test(text) && line.text.slice(0, at - line.from).trim()) text = `\n${text}`;
      view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, scrollIntoView: true });
      view.focus();
    },
    text: () => view.state.doc.toString(),
  };
}

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg|heic)$/i;

/** Lines that hold a cursor or selection show their raw markup. */
function activeLines(state) {
  const lines = new Set();
  for (const r of state.selection.ranges) {
    const from = state.doc.lineAt(r.from).number;
    const to = state.doc.lineAt(r.to).number;
    for (let n = from; n <= to; n++) lines.add(n);
  }
  return lines;
}

function livePreview(opts) {
  const build = (view) => {
    const { state } = view;
    const active = view.hasFocus ? activeLines(state) : new Set();
    const ranges = [];
    const add = (from, to, deco) => ranges.push({ from, to, deco });
    const lineOf = (pos) => state.doc.lineAt(pos).number;
    // Labels with a `[label]: url` line. Any other `[text]` parses as a link too, but is only text (`list[0]`, `[sic]`).
    let labels = null;
    const defined = (label) => {
      labels ??= new Set([...state.doc.toString().matchAll(/^ {0,3}\[([^\]\n]+)\]:/gm)].map((m) => m[1].trim().toLowerCase()));
      return labels.has(label.trim().toLowerCase());
    };
    const plainBrackets = (link) => {
      if (link.getChild('URL') || state.sliceDoc(link.from - 1, link.from) === '[') return false;
      const ref = link.getChild('LinkLabel');
      const [open, close] = link.getChildren('LinkMark');
      const label = ref && ref.to - ref.from > 2 ? state.sliceDoc(ref.from + 1, ref.to - 1) : state.sliceDoc(open.to, close.from);
      return !/^!\w+$/.test(label) && !defined(label);
    };

    // YAML frontmatter isn't markdown (its closing --- would read as a heading underline): show it as quiet properties.
    const fmEnd = frontmatterEnd(state);
    for (let pos = 0; pos < fmEnd; ) {
      const line = state.doc.lineAt(pos);
      add(line.from, line.from, Decoration.line({ class: 'cm-fm' }));
      pos = line.to + 1;
    }

    for (const { from, to } of view.visibleRanges) {
      syntaxTree(state).iterate({
        from: Math.max(from, fmEnd),
        to,
        enter(node) {
          const name = node.name;
          if (node.from < fmEnd) return;
          const onActive = active.has(lineOf(node.from));
          if (name === 'TaskMarker') {
            const checked = /\[[xX]\]/.test(state.sliceDoc(node.from, node.to));
            const line = state.doc.lineAt(node.from);
            if (checked) add(line.from, line.from, Decoration.line({ class: 'cm-task-done' }));
            add(node.from, node.to, Decoration.replace({ widget: new CheckboxWidget(checked) }));
            return;
          }
          if (name === 'FencedCode') {
            // A shaded box, with the ``` fences hidden unless the cursor is somewhere in the block.
            const first = lineOf(node.from);
            const last = lineOf(node.to);
            let blockActive = false;
            for (let n = first; n <= last; n++) if (active.has(n)) blockActive = true;
            for (let n = first; n <= last; n++) {
              const line = state.doc.line(n);
              const fence = !blockActive && (n === first || (n === last && /^\s*(```|~~~)/.test(line.text)));
              const cls = `cm-codeblock${n === first ? ' cm-codeblock-first' : ''}${n === last ? ' cm-codeblock-last' : ''}${fence ? ' cm-codeblock-fence' : ''}`;
              add(line.from, line.from, Decoration.line({ class: cls }));
            }
            if (!blockActive) {
              const c = node.node.cursor();
              if (c.firstChild()) {
                do {
                  if (c.name === 'CodeMark' || c.name === 'CodeInfo') add(c.from, c.to, Decoration.replace({}));
                  else if (c.name === 'QuoteMark') add(c.from, state.sliceDoc(c.to, c.to + 1) === ' ' ? c.to + 1 : c.to, Decoration.replace({}));
                } while (c.nextSibling());
              }
            }
            return false;
          }
          if (name === 'Blockquote') {
            const first = state.doc.lineAt(node.from);
            const callout = /^>\s*\[!(\w+)\]([+-]?)\s*(.*)$/.exec(first.text);
            const lastLine = lineOf(node.to);
            for (let n = first.number; n <= lastLine; n++) {
              const line = state.doc.line(n);
              const type = callout && (CALLOUT_ICONS[callout[1].toLowerCase()] ? callout[1].toLowerCase() : 'note');
              const cls = callout
                ? `cm-callout cm-callout-${type}${n === first.number ? ' cm-callout-first' : ''}${n === lastLine ? ' cm-callout-last' : ''}`
                : 'cm-blockquote';
              add(line.from, line.from, Decoration.line({ class: cls }));
            }
            if (callout && !active.has(first.number)) {
              // `> [!warning] Title` -> the title, or the type's name when there isn't one.
              const markerStart = first.from + first.text.indexOf('[!');
              const markerEnd = first.from + first.text.indexOf(']', markerStart - first.from) + 1 + callout[2].length;
              const label = callout[3] ? '' : callout[1][0].toUpperCase() + callout[1].slice(1).toLowerCase();
              add(markerStart, Math.min(markerEnd + (callout[3] ? 1 : 0), first.to), label ? Decoration.replace({ widget: new CalloutLabel(callout[1], label) }) : Decoration.replace({}));
            }
            return;
          }
          if (name === 'Link' && plainBrackets(node.node)) {
            add(node.from, node.to, Decoration.mark({ class: 'cm-not-link' }));
            return;
          }
          if (onActive) return;
          if (name === 'HorizontalRule') {
            add(node.from, node.to, Decoration.replace({ widget: new RuleWidget() }));
            return false;
          }
          if (HIDE.has(name)) {
            // A heading's `# ` takes its trailing space with it.
            const end = name === 'HeaderMark' && state.sliceDoc(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
            const endQ = name === 'QuoteMark' && state.sliceDoc(end, end + 1) === ' ' ? end + 1 : end;
            if (endQ > node.from) add(node.from, endQ, Decoration.replace({}));
            return;
          }
          if (name === 'ListMark') {
            const mark = state.sliceDoc(node.from, node.to);
            // A task's `-` stays out of the way; plain bullets become dots.
            const isTask = /^\s*\[[ xX]\]/.test(state.sliceDoc(node.to + 1, node.to + 5));
            if (isTask) add(node.from, Math.min(node.to + 1, state.doc.length), Decoration.replace({}));
            else if (/^[-*+]$/.test(mark)) add(node.from, node.to, Decoration.replace({ widget: new BulletWidget() }));
            return;
          }
          // `[[wikilink]]` parses as a link inside brackets; the wikilink pass below handles it.
          if (name === 'Link' && state.sliceDoc(node.from - 1, node.from) === '[' && state.sliceDoc(node.to, node.to + 1) === ']') return false;
          // So does `![[embed]]` (as an image of a link): that pass shows the picture.
          if (name === 'Image' && state.sliceDoc(node.from, node.from + 3) === '![[') return false;
          // A callout's `[!type]` reads as a link too; the Blockquote branch above deals with it.
          if (name === 'Link' && /^\[!\w+\]$/.test(state.sliceDoc(node.from, node.to))) return false;
          if (name === 'Link' || name === 'Image') {
            // [text](url): keep the text, hide the brackets and url.
            const marks = [];
            let url = null;
            const c = node.node.cursor();
            if (c.firstChild()) {
              do {
                if (c.name === 'LinkMark') marks.push([c.from, c.to]);
                // `<…>` around an address (one with spaces, say) isn't part of it.
                if (c.name === 'URL') url = state.sliceDoc(c.from, c.to).replace(/^<(.*)>$/, '$1');
              } while (c.nextSibling());
            }
            if (name === 'Image' && url) {
              const resolved = opts.resolveImage?.(url) ?? url;
              const link = node.node.parent.name === 'Link' && node.node.parent.getChild('URL');
              const href = link ? state.sliceDoc(link.from, link.to) : undefined;
              add(node.from, node.to, Decoration.replace({ widget: new ImageWidget(resolved, '', href) }));
              return false;
            }
            if (marks.length >= 2) {
              add(marks[0][0], marks[0][1], Decoration.replace({}));
              add(marks[1][0], node.to, Decoration.replace({}));
              add(marks[0][1], marks[1][0], Decoration.mark({ class: 'cm-link-text', attributes: url ? { 'data-href': url } : {} }));
            }
            // Into the link's text, for its own bold or picture.
            return;
          }
        },
      });

      // Obsidian syntax CodeMirror doesn't parse: ![[embed]], [[wikilink|alias]], #tags, Tasks' dates.
      const base = Math.max(from, fmEnd);
      if (base >= to) continue;
      const text = state.sliceDoc(base, to);
      // Off the cursor's line they read as words in small chips rather than emoji; on it, as typed.
      // [ \t], not \s: a field never runs onto the next line.
      for (const m of text.matchAll(/(?:[📅⏳🛫✅➕❌]\uFE0F?[ \t]*\d{4}-\d{2}-\d{2}|\(@\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2})?\)|[⏫🔼🔽🔺⏬]\uFE0F?|🔁\uFE0F?[ \t]*every[^📅⏳🛫✅➕❌⏫🔼🔽🔺⏬(\n]*)/gu)) {
        const start = base + m.index;
        // Only in a todo: anywhere else 🔼 is just an arrow.
        if (inCode(state, start) || !/^[\s>]*(?:[-*+]|\d+[.)])\s+\[.\]\s/u.test(state.doc.lineAt(start).text)) continue;
        const field = m[0].trimEnd();
        if (active.has(lineOf(start))) add(start, start + field.length, Decoration.mark({ class: 'cm-taskfield' }));
        else {
          const due = /📅\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u.exec(state.doc.lineAt(start).text)?.[1];
          add(start, start + field.length, Decoration.replace({ widget: new TaskFieldWidget(fieldLabel(field, due)) }));
        }
      }
      for (const m of text.matchAll(/(!?)\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g)) {
        const start = base + m.index;
        const end = start + m[0].length;
        // In a table the alias's pipe is escaped (`[[Note\|Alias]]`); the backslash isn't part of the name.
        const target = m[2].replace(/\\$/, '').trim();
        if (inCode(state, start)) continue;
        const onActive = active.has(lineOf(start));
        if (m[1] && IMAGE_EXT.test(target) && !onActive) {
          add(start, end, Decoration.replace({ widget: new ImageWidget(opts.resolveEmbed?.(target) ?? target, target) }));
        } else if (!m[1]) {
          if (!onActive) {
            add(start, start + 2, Decoration.replace({}));
            if (m[3]) add(start + 2, start + 3 + m[2].length, Decoration.replace({}));
            add(end - 2, end, Decoration.replace({}));
          }
          add(start, end, Decoration.mark({ class: 'cm-wikilink', attributes: { 'data-link': target } }));
        }
      }
      for (const m of text.matchAll(/==(?=\S)([^=\n]*[^=\s])==/g)) {
        const start = base + m.index;
        if (inCode(state, start)) continue;
        if (!active.has(lineOf(start))) {
          add(start, start + 2, Decoration.replace({}));
          add(start + m[0].length - 2, start + m[0].length, Decoration.replace({}));
        }
        add(start, start + m[0].length, Decoration.mark({ class: 'cm-highlight' }));
      }
      for (const m of text.matchAll(/(^|[\s(])(#[\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*)/gu)) {
        const start = base + m.index + m[1].length;
        if (inCode(state, start) || state.sliceDoc(start, start + 2) === '# ') continue;
        // Punctuation right after a tag sits against the chip, not a padding's width away ("#ideas." not "#ideas .").
        const tight = /[.,;:!?)]/.test(state.sliceDoc(start + m[2].length, start + m[2].length + 1));
        add(start, start + m[2].length, Decoration.mark({ class: tight ? 'cm-tag cm-tag-tight' : 'cm-tag' }));
      }
    }

    // RangeSetBuilder needs sorted, non-overlapping replaces; marks and lines may share positions.
    ranges.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
    const builder = new RangeSetBuilder();
    let replacedTo = -1;
    for (const r of ranges) {
      const isReplace = r.deco.spec.widget !== undefined || (r.to > r.from && !r.deco.spec.class && !r.deco.spec.attributes);
      if (isReplace && r.from < replacedTo) continue;
      // A plugin may not replace a line break (CodeMirror throws, and the note won't open): an image whose alt text
      // wraps, a link title over two lines. Those stay as typed.
      if (isReplace && r.to > state.doc.lineAt(r.from).to) continue;
      builder.add(r.from, r.to, r.deco);
      if (isReplace) replacedTo = r.to;
    }
    return builder.finish();
  };

  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.build(view);
      }
      update(u) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.build(u.view);
        }
      }
      build(view) {
        this.decorations = build(view);
        this.checkboxes = this.decorations.update({ filter: (_from, _to, deco) => deco.spec.widget instanceof CheckboxWidget });
      }
    },
    {
      decorations: (v) => v.decorations,
      // A checkbox shows even on the caret's line, so the caret steps over it, never unseen into its `[ ]`.
      provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.checkboxes ?? Decoration.none),
    },
  );
}

/** End of a leading `---` YAML block (just past its closing line), or 0. */
function frontmatterEnd(state) {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text.trimEnd() !== '---') return 0;
  for (let n = 2; n <= Math.min(doc.lines, 200); n++) {
    if (doc.line(n).text.trimEnd() === '---') return doc.line(n).to;
  }
  return 0;
}

function inCode(state, pos) {
  for (let n = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (['InlineCode', 'FencedCode', 'CodeBlock', 'CodeText'].includes(n.name)) return true;
  }
  return false;
}

/** Flips the `[ ]` at `pos` (a TaskMarker), as a normal undoable edit. */
function toggleTask(view, pos) {
  const marker = view.state.sliceDoc(pos, pos + 3);
  if (!/^\[[ xX]\]$/.test(marker)) return false;
  view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: marker[1] === ' ' ? 'x' : ' ' }, userEvent: 'input.toggle' });
  buzz(marker[1] === ' ' ? 'confirm' : 'toggle');
  return true;
}

// Pasting a URL over selected text links the text instead of replacing it (as Obsidian and GitHub do).
function pasteLink(e, view) {
  const url = e.clipboardData?.getData('text/plain').trim();
  if (!url || !/^(https?:\/\/|mailto:)\S+$/i.test(url)) return false;
  const { from, to } = view.state.selection.main;
  const text = view.state.sliceDoc(from, to);
  // Not over a URL (that's a replacement), across brackets (they'd break the link), or in code or frontmatter.
  if (view.state.selection.ranges.length > 1 || !text || /[\n[\]]/.test(text) || /^\w+:\/\//.test(text)) return false;
  if (inCode(view.state, from) || from < frontmatterEnd(view.state)) return false;
  e.preventDefault();
  // A bracket without its other half would end the link early, or never.
  let open = 0;
  for (const c of url) {
    if (c === '(') open++;
    else if (c === ')' && --open < 0) break;
  }
  const insert = `[${text}](${open ? url.replace(/\(/g, '%28').replace(/\)/g, '%29') : url})`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    userEvent: 'input.paste',
    scrollIntoView: true,
  });
  return true;
}

/**
 * Builds an editor in `parent`.
 *  doc            initial text
 *  onChange(text) every edit
 *  onOpenLink(target, {newTab, path})  [[wikilink]] or url clicked; `path`: the note a relative link points at, if it's there
 *  readOnly                      a page to read (a shared note), not edit
 *  resolveEmbed(name) -> url     for ![[image.png]]; or a Promise of one, the same object for the same name
 *  resolveImage(src) -> url      for ![](relative/path.png); likewise
 *  loadEmbed(name) -> Promise<{path, title, content, resolveEmbed?, resolveImage?} | null>  for ![[Note]]
 *  highlight                     words (lower case) to light up, from the search the note was opened from
 *  path                          this note's path (so an embed never shows it inside itself)
 *  linkTargets() -> [{label, detail}]  for [[ completion
 *  uploadFile(file) -> Promise<string>  pasted/dropped file; returns the text to insert
 *  onLateEmbed(note, embed, before, after) -> Promise  a file finished uploading after destroy(note): the text without and with it
 */
export function createEditor(opts) {
  const embedCache = opts.embedCache ?? new Map();
  const completeLinks = (ctx) => {
    const m = ctx.matchBefore(/\[\[[^\]\n]*/);
    if (!m || !opts.linkTargets || inCode(ctx.state, m.from)) return null;
    return {
      from: m.from + 2,
      // The closing ]] is often there already (typing [[ closes the brackets): use it rather than add another. In a
      // link that was there before, the rest of its old name goes and its #heading and |alias stay.
      options: opts.linkTargets().map((o) => ({
        label: o.label,
        detail: o.detail,
        apply: (view, _c, from, to) => {
          const rest = /^[^[\]|#]*?((?:#[^[\]|]*?)?(?:\\?\|[^[\]]*)?)\]\]/.exec(view.state.sliceDoc(to, view.state.doc.lineAt(to).to));
          const insert = `${o.label}${rest?.[1] ?? ''}]]`;
          view.dispatch({ changes: { from, to: to + (rest?.[0].length ?? 0), insert }, selection: { anchor: from + insert.length } });
        },
      })),
      validFor: /^[^\]\n]*$/,
    };
  };

  // Typing "/" at the start of a line or after a space offers the editor's own commands (/table) and plugin ones
  // (/mermaid, /today, …).
  // Ranked by hand rather than CodeMirror's fuzzy match (which put /today above /template for "ta" and lit up
  // scattered letters): a command that starts with what's typed, then one whose name has a word that does, then
  // the letters in order. Only a prefix is highlighted.
  const completeCommands = (ctx) => {
    const m = ctx.matchBefore(/(?:^|\s)\/[\w-]*$/);
    if (!m) return null;
    const slash = m.from + m.text.indexOf('/');
    if (inCode(ctx.state, slash)) return null;
    const typed = ctx.state.sliceDoc(slash + 1, ctx.pos).toLowerCase();
    // Just the "/": the menu is opening.
    if (!typed) buzz('tick');
    const rank = (c) => {
      if (c.id.toLowerCase().startsWith(typed)) return 0;
      if (c.name.toLowerCase().split(/\W+/).some((w) => w.startsWith(typed))) return 1;
      let i = 0;
      for (const ch of c.id.toLowerCase()) if (ch === typed[i]) i++;
      return i === typed.length ? 2 : -1;
    };
    const commands = [...CORE_COMMANDS.filter((c) => !c.available || c.available(opts)), ...registry.commands]
      .map((c) => ({ c, r: rank(c) }))
      .filter(({ r }) => r >= 0)
      .sort((a, b) => a.r - b.r || a.c.id.localeCompare(b.c.id));
    return {
      from: slash,
      filter: false,
      getMatch: (completion) => (typed && completion.label.toLowerCase().startsWith(`/${typed}`) ? [1, typed.length + 1] : []),
      options: commands.map(({ c }) => ({
        label: `/${c.id}`,
        detail: c.name,
        icon: c.icon ?? 'bolt',
        apply: (view, _completion, from, to) => {
          view.dispatch({ changes: { from, to, insert: '' } });
          buzz('tick');
          Promise.resolve(c.run(commandContext(view, opts), opts)).catch((err) => opts.onError?.(err));
        },
      })),
    };
  };

  // An embed on a line of its own at `pos` (the cursor by default).
  const insertEmbed = (view, text, pos) => {
    const at = pos ?? view.state.selection.main.head;
    const line = view.state.doc.lineAt(at);
    const table = tableNode(view.state, at);
    // A line break would cut a table's row in two, a line right under a table is another row of it, and one right
    // above it stops it being a table.
    const inRow = table && at > table.from && at < table.to;
    const under = table || (line.from > 0 && !line.length && tableNode(view.state, line.from - 1));
    const insert = inRow ? text : (line.length && at === line.to ? '\n' : '') + (under && at >= under.to ? '\n' : '') + text + (table && at <= table.from ? '\n\n' : '\n');
    view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length } });
  };

  // A file's embed, once it's uploaded. The note may have closed meanwhile: its text still takes the embed, but only
  // the page can save that.
  let left = null;
  const insertUploaded = async (view, text, pos) => {
    const before = view.state.doc.toString();
    insertEmbed(view, text, pos);
    if (left) await opts.onLateEmbed?.(left, text, before, view.state.doc.toString());
  };

  // Where dropped files go, kept in step with edits made while they upload (and each one goes after the last).
  const drops = new Set();
  const insertFiles = async (view, files, pos) => {
    if (!opts.uploadFile || !files.length) return false;
    const drop = { pos };
    if (pos != null) drops.add(drop);
    for (const file of files) {
      try {
        const text = await opts.uploadFile(file);
        await insertUploaded(view, text, drop.pos);
      } catch (err) {
        opts.onError?.(err);
      }
    }
    drops.delete(drop);
    return true;
  };

  const doc = Text.of((opts.doc ?? '').split(/\r\n?|\n/));
  // Undo steps only make sense against the exact document they were made on.
  // Rebuild live bindings and plugins even when resuming a tab.
  const resume = opts.resume?.doc.eq(doc) ? opts.resume : null;
  const view = new EditorView({
    parent: opts.parent,
    // The page sits in <m3e-theme>, and CodeMirror follows the slot into that element's shadow root, then looks
    // for focus and the selection there and never finds them: typing lands wherever the browser's caret was.
    root: document,
    state: EditorState.create({
      doc,
      // Not at 0: a caret there counts as being in the frontmatter, which would show it as raw YAML until the first
      // tap (touch screens don't focus the note on open).
      selection: resume?.selection ?? { anchor: doc.length },
      extensions: [
        history(),
        resume ? historyField.init(() => resume.history) : [],
        // Tabs indent, as in Obsidian, so nested lists line up in both apps; editor.css makes each one wide enough to read.
        indentUnit.of('\t'),
        EditorState.tabSize.of(4),
        indentOnInput(),
        closeBrackets(),
        highlightSelectionMatches(),
        searchHits(opts.highlight ?? []),
        EditorView.lineWrapping,
        // Room to keep clear when scrolling the cursor into view (the Android app's toolbar floats over the page bottom).
        EditorView.scrollMargins.of(() => ({ bottom: opts.bottomMargin?.() ?? 0 })),
        // One Enter on an empty item leaves the list, as in Obsidian, rather than spacing the list out first.
        Prec.high(keymap.of([{ key: 'Enter', run: insertNewlineContinueMarkupCommand({ nonTightLists: false }) }])),
        // Its own paste of an address over text would come before pasteLink.
        markdown({ base: markdownLanguage, extensions: manyLinks, codeLanguages: languages, addKeymap: true, pasteURLAsLink: false }),
        syntaxHighlighting(highlight),
        livePreview(opts),
        properties,
        looseTask,
        titleFirst,
        pluginBlocks,
        tableEditing,
        tables,
        noteEmbeds({ ...opts, embedCache }),
        autocompletion({ override: [completeLinks, completeCommands], icons: false, addToOptions: [{ render: commandIcon, position: 20 }] }),
        placeholderExt(opts.placeholder ?? (opts.readOnly ? '' : newNoteHint())),
        ...(opts.readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
        // Live co-editing (live.js), when the note is open on the server for that.
        ...(opts.extensions ?? []),
        // Tab takes the highlighted suggestion ([[link]] or /command); in a table it goes to the next cell; otherwise it
        // indents as usual.
        keymap.of([{ key: 'Tab', run: acceptCompletion }, { key: 'Tab', run: nextCell, shift: prevCell }, { key: 'Enter', run: enterAfterTitle }, { key: 'Enter', run: tableEnter }]),
        // At the top: at the bottom the phone's keyboard and toolbar cover it.
        search({ top: true }),
        keymap.of([...closeBracketsKeymap, ...markdownKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
        // writingsuggestions: no macOS/Chrome predicted words greyed in after the cursor (they look like note text).
        EditorView.contentAttributes.of({ spellcheck: 'true', autocapitalize: 'sentences', writingsuggestions: 'false', 'aria-label': 'Note text' }),
        EditorView.updateListener.of((u) => {
          if (!u.docChanged) return;
          for (const drop of drops) drop.pos = u.changes.mapPos(drop.pos, 1);
          opts.onChange?.(u.state.doc.toString());
        }),
        EditorView.domEventHandlers({
          mousedown(e, view) {
            const el = e.target;
            const block = el.closest?.('.cm-plugin-block');
            if (block) {
              // Into the block's source, on its first line of code.
              e.preventDefault();
              const line = view.state.doc.lineAt(view.posAtDOM(block));
              const target = view.state.doc.line(Math.min(line.number + 1, view.state.doc.lines));
              view.dispatch({ selection: { anchor: target.to } });
              view.focus();
              return true;
            }
            if (el.closest?.('.cm-properties')) {
              e.preventDefault();
              view.dispatch({ selection: { anchor: view.state.doc.line(Math.min(2, view.state.doc.lines)).to } });
              view.focus();
              return true;
            }
            if (el instanceof HTMLInputElement && el.classList.contains('cm-task')) {
              e.preventDefault();
              return toggleTask(view, view.posAtDOM(el));
            }
            const link = el.closest?.('.cm-wikilink');
            const href = el.closest?.('.cm-link-text, .cm-url');
            // Plain click opens a link when its markup is hidden (Obsidian live preview); otherwise Ctrl/Cmd+click.
            const modifier = e.metaKey || e.ctrlKey;
            const lineActive = view.hasFocus && activeLines(view.state).has(view.state.doc.lineAt(view.posAtDOM(el)).number);
            if (link && (modifier || !lineActive)) {
              e.preventDefault();
              buzz('tick');
              opts.onOpenLink?.(link.dataset.link ?? link.textContent, { newTab: e.shiftKey });
              return true;
            }
            if (href && (modifier || !lineActive)) {
              // From the text, not the element: a highlighted search word splits an address into several.
              let node = syntaxTree(view.state).resolveInner(view.posAtDOM(href), 1);
              while (node.parent && node.name !== 'URL') node = node.parent;
              // A `[text][ref]` link has none of its own.
              const url = (href.dataset.href ?? (node.name === 'URL' ? view.state.sliceDoc(node.from, node.to) : '')).replace(/^<(.*)>$/, '$1');
              if (/^(https?:|mailto:)/i.test(url)) {
                e.preventDefault();
                opts.onOpenLink?.(url, { external: true });
                return true;
              }
              const note = noteLink(url, opts.path);
              if (note) {
                e.preventDefault();
                buzz('tick');
                opts.onOpenLink?.(note.target, { newTab: e.shiftKey, path: note.path });
                return true;
              }
            }
            return false;
          },
          paste(e, view) {
            const files = [...(e.clipboardData?.files ?? [])];
            // Without an uploader (an older Android app) leave the paste to the browser rather than swallow the image.
            if (!files.length || !opts.uploadFile) {
              // An image copied from a web page arrives as HTML with no file: fetch it and upload it like a pasted one.
              if (pasteHtmlImage(e, { uploadFile: opts.uploadFile, insert: (text) => insertUploaded(view, text).catch((err) => opts.onError?.(err)), onError: opts.onError })) return true;
              return pasteLink(e, view);
            }
            e.preventDefault();
            insertFiles(view, files);
            return true;
          },
          drop(e, view) {
            const files = [...(e.dataTransfer?.files ?? [])];
            if (!files.length || !opts.uploadFile) return false;
            e.preventDefault();
            insertFiles(view, files, view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? undefined);
            return true;
          },
        }),
      ],
    }),
  });

  return {
    view,
    snapshot() {
      const { doc, selection } = view.state;
      return { doc, selection, history: view.state.field(historyField) };
    },
    getText: () => view.state.doc.toString(),
    /** After the note at `path` changed elsewhere: if an embed (at any depth) shows it, every embed is fetched again. */
    async refreshEmbed(path) {
      const shown = await Promise.all(embedCache.values());
      // Also gone if the note closed meanwhile.
      if (!view.dom.isConnected || !shown.some((note) => note?.path === path)) return;
      embedCache.clear();
      view.dispatch({ effects: redrawEmbeds.of(null) });
    },
    /** Replaces the text (a newer version from elsewhere), keeping the cursor near where it was. Not undoable into. */
    setText(text) {
      const doc = view.state.toText(text);
      const head = Math.min(view.state.selection.main.head, doc.length);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc },
        selection: { anchor: head },
        // Kept out of undo history: Ctrl+Z must never bring back the old version (autosave would then write it over
        // the new one with the new hash, silently undoing someone else's edit).
        annotations: [EditorView.announce.of('Note updated'), Transaction.addToHistory.of(false)],
      });
    },
    focus(atEnd) {
      if (atEnd) view.dispatch({ selection: { anchor: view.state.doc.length } });
      view.focus();
    },
    /** Puts the cursor on a 0-based line, e.g. a todo opened from the list. */
    goToLine(n) {
      const line = view.state.doc.line(Math.min(Math.max(n + 1, 1), view.state.doc.lines));
      view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
      view.focus();
    },
    /** heading (steps through h1–h3), h1, h2, h3, task, bullet, numbered, quote, bold, italic, strike, code, link, indent, outdent, undo, redo, find. */
    format(kind) {
      // The panel focuses its Find field; the view.focus() below would take that back.
      if (kind === 'find') return openSearchPanel(view);
      // A table cell being edited has its own selection; headings, lists and indents have no place in one.
      const cell = view.dom.querySelector('.cm-cell-edit textarea');
      if (cell && kind !== 'undo' && kind !== 'redo') {
        const [open, close] = CELL_MARKS[kind] ?? [];
        if (!open) return;
        const { selectionStart: a, selectionEnd: b, value } = cell;
        cell.setRangeText(open + value.slice(a, b) + close, a, b);
        cell.setSelectionRange(a + open.length, b + open.length);
        cell.dispatchEvent(new Event('input'));
        return cell.focus();
      }
      // One heading button: plain → H1 → H2 → H3 → plain, read from the caret's line.
      if (kind === 'heading') {
        const now = kindOf(view.state.doc.lineAt(view.state.selection.main.from).text.match(LINE_START)[2]);
        kind = { h1: 'h2', h2: 'h3', h3: 'h3' }[now] ?? 'h1';
        buzz('tick');
      }
      if (LINE_KINDS[kind]) formatLines(view, kind);
      else FORMATS[kind]?.(view);
      view.focus();
    },
    /** Lights up these words instead (the search changed; none clears them). */
    setHighlight: (words) => view.dispatch({ effects: setHits.of(words) }),
    /** Puts an embed on a line of its own at the cursor (or into the table cell the cursor is in). */
    insertEmbed: (text) => insertEmbed(view, text),
    /** Uploads files and puts their embeds at the cursor, as a paste or drop does. */
    insertFiles: (files) => insertFiles(view, files),
    /** `note`: whatever onLateEmbed needs to find the note again. */
    destroy(note) {
      left = note;
      view.destroy();
    },
  };
}
