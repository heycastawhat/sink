// Editing a GFM table's source (Obsidian's Advanced Tables): Tab and Enter move between cells and line the pipes up,
// a toolbar over the table adds, removes and aligns rows and columns, and Enter after a `| header |` line or a paste
// of spreadsheet cells starts a table.
import { redo, undo } from '@codemirror/commands';
import { EditorSelection, EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView, showTooltip } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { cellSpans, normalizeLineEndings, tableCells } from './util.js';

const cellsOf = (text) => cellSpans(text).map(([a, b]) => text.slice(a, b).trim());

/** The Table node around `pos`, excluding quotes and list markers just like the preview widget. */
export function tableNode(state, pos) {
  for (const side of [-1, 1]) {
    let table = null;
    for (let n = syntaxTree(state).resolveInner(pos, side); n; n = n.parent) {
      if (n.name === 'Blockquote') return null;
      if (n.name === 'Table') table = n;
    }
    // Rewriting whole lines would turn a list marker before the header into a cell.
    if (table) return state.sliceDoc(state.doc.lineAt(table.from).from, table.from).trim() ? null : table;
  }
  return null;
}

function inCode(state, pos) {
  for (let n = syntaxTree(state).resolveInner(pos, -1); n; n = n.parent) {
    if (/^(FencedCode|CodeBlock|HTMLBlock|CommentBlock|Blockquote|Table)$/.test(n.name)) return true;
  }
  return false;
}

// A click edits one cell inside the widget. Keyboard selections in the document can still edit the source.
const editCell = StateEffect.define();
export const activeCell = StateField.define({
  create: () => null,
  update(cell, tr) {
    for (const effect of tr.effects) if (effect.is(editCell)) return effect.value;
    if (tr.selection) return null;
    if (!cell || !tr.docChanged) return cell;
    // Someone else's edit: rows or columns may have moved, so find the cell again from the mapped caret.
    const head = tr.state.selection.main.head;
    const node = tableNode(tr.state, head);
    if (!node) return null;
    const line = tr.state.doc.lineAt(head);
    const row = Math.max(0, line.number - tr.state.doc.lineAt(node.from).number - 1);
    const spans = cellSpans(line.text);
    const at = spans.findIndex(([, b]) => head - line.from <= b);
    // A cell missing from a short row has no span to find.
    const col = at < 0 || cell.col >= spans.length ? cell.col : at;
    return row === cell.row && col === cell.col ? cell : { ...cell, row, col };
  },
});

/** Bind a rendered table to its Markdown. Only the active cell needs a native editing surface. */
export function bindTable(view, wrap, active, head, rows) {
  const table = wrap.querySelector('table');
  const firstLine = () => {
    const node = tableNode(view.state, view.posAtDOM(wrap));
    return node && view.state.doc.lineAt(node.from);
  };
  wrap.addEventListener('mousedown', (e) => {
    const td = e.target.closest('td, th');
    if (!td || e.target.closest('textarea') || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const first = firstLine();
    if (!first) return;
    const row = td.parentElement.rowIndex, col = td.cellIndex;
    const line = view.state.doc.line(first.number + (row ? row + 1 : 0));
    const anchor = line.from + (cellSpans(line.text)[col]?.[0] ?? line.length);
    view.dispatch({ selection: { anchor }, effects: editCell.of({ row, col, offset: 0 }) });
  });
  if (!active) return;

  const { row, col, offset, select } = active;
  const td = table.rows[row]?.cells[col];
  if (!td) return;
  const input = document.createElement('textarea');
  input.setAttribute('aria-label', `Row ${row + 1}, column ${col + 1}`);
  input.value = tableCells(row ? rows[row - 1] : head)[col] ?? '';
  // Let normal table layout size the cell as the text wraps. The textarea fills that space.
  const mirror = document.createElement('span');
  mirror.textContent = input.value;
  td.replaceChildren(mirror, input);
  td.classList.add('cm-cell-edit');
  queueMicrotask(() => {
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    if (select) input.select();
    else input.setSelectionRange(Math.min(offset, input.value.length), Math.min(offset, input.value.length));
    input.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  // If the table is redrawn around this cell (an edit from elsewhere), the caret goes back where it was.
  const keepCaret = () => Object.assign(active, { offset: input.selectionStart, select: false });
  for (const type of ['input', 'keyup', 'mouseup']) input.addEventListener(type, keepCaret);
  input.addEventListener('input', () => {
    const first = firstLine();
    if (!first) return;
    const line = view.state.doc.line(first.number + (row ? row + 1 : 0));
    const spans = cellSpans(line.text);
    const [a, b] = spans[col] ?? [line.length, line.length];
    // Markdown rows cannot contain literal newlines or unescaped cell separators.
    mirror.textContent = input.value;
    const value = input.value.replace(/\n/g, ' ').replace(/(\\*)\|/g, (_, slashes) => slashes + (slashes.length % 2 ? '\\\\|' : '\\|'));
    // Materialize missing cells in short rows. An empty first or last cell needs an outer pipe.
    let prefix = '';
    if (!spans[col]) prefix = (spans.at(-1)[1] === line.length ? '|' : '') + ' |'.repeat(col - spans.length);
    else if (col === 0 && !line.text.slice(0, a).includes('|') && !value.trim()) prefix = '|';
    const close = b === line.length && (!spans[col] || !value.trim());
    const insert = prefix + ' ' + value + ' ' + (close ? '|' : '');
    const from = line.from + a, to = line.from + b;
    const end = view.state.doc.line(first.number + rows.length + 1).to;
    wrap.pendingSource = view.state.sliceDoc(first.from, from) + insert + view.state.sliceDoc(to, end);
    view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + prefix.length + 1 }, effects: editCell.of(active), userEvent: 'input.type' });
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
      // The note's history, not the textarea's own: that starts over in every cell.
      e.preventDefault();
      (key === 'y' || e.shiftKey ? redo : undo)(view);
      if (!view.state.field(activeCell)) view.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      input.blur();
      view.focus();
    } else if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      if (e.key === 'Enter') tableEnter(view);
      else (e.shiftKey ? prevCell : nextCell)(view);
      if (!view.state.field(activeCell)) view.focus();
    }
  });
  input.addEventListener('blur', () => {
    queueMicrotask(() => {
      if (!input.isConnected || view.state.field(activeCell) !== active) return;
      const node = tableNode(view.state, view.state.selection.main.head);
      if (node) view.dispatch({ selection: { anchor: Math.min(node.to + 1, view.state.doc.length) } });
    });
  });
}

/** The table at the caret as rows of cell text (the header first, no rule line), and where in it the caret is. */
function current(state) {
  if (state.readOnly) return null;
  const pos = state.selection.main.head;
  const node = tableNode(state, pos);
  if (!node) return null;
  const first = state.doc.lineAt(node.from);
  const last = state.doc.lineAt(node.to);
  const lines = [];
  for (let n = first.number; n <= last.number; n++) lines.push(state.doc.line(n).text);
  const rows = lines.filter((_, i) => i !== 1).map(cellsOf);
  const width = Math.max(...rows.map((r) => r.length));
  for (const r of rows) while (r.length < width) r.push('');
  const align = Array.from({ length: width }, (_, c) => {
    const d = cellsOf(lines[1] ?? '')[c] ?? '';
    return /^:-*:$/.test(d) ? 'center' : /^-*:$/.test(d) ? 'right' : /^:/.test(d) ? 'left' : '';
  });
  const table = { from: first.from, to: last.to, indent: first.text.match(/^\s*/)[0], rows, align };
  const cell = state.field(activeCell);
  if (cell && cell.row < rows.length && cell.col < width) return { ...table, ...cell };
  const line = state.doc.lineAt(pos);
  const i = line.number - first.number;
  const spans = cellSpans(line.text);
  let col = spans.findIndex(([, b]) => pos - line.from <= b);
  if (col < 0) col = spans.length - 1;
  const raw = line.text.slice(...spans[col]);
  const offset = i === 1 ? 0 : Math.max(0, pos - line.from - spans[col][0] - (raw.length - raw.trimStart().length));
  return { ...table, row: Math.max(0, i - 1), col: Math.min(col, width - 1), offset };
}

/** The table as text with its columns padded to line up, and the caret's place (or its cell selected) in it. */
function render(t, select) {
  const w = t.align.map((_, c) => Math.max(3, ...t.rows.map((r) => r[c].length)));
  const left = (s, c) => {
    const gap = w[c] - s.length;
    return !s ? 0 : t.align[c] === 'right' ? gap : t.align[c] === 'center' ? gap >> 1 : 0;
  };
  const pad = (s, c) => ' '.repeat(left(s, c)) + s + ' '.repeat(w[c] - s.length - left(s, c));
  const row = (r) => `${t.indent}| ${r.map(pad).join(' | ')} |`;
  const end = (a, side) => (a === 'center' || a === side ? ':' : '-');
  const rule = `${t.indent}| ${t.align.map((a, c) => end(a, 'left') + '-'.repeat(w[c] - 2) + end(a, 'right')).join(' | ')} |`;
  const lines = [row(t.rows[0]), rule, ...t.rows.slice(1).map(row)];
  const cell = t.rows[t.row][t.col];
  let at = t.from + lines.slice(0, t.row && t.row + 1).reduce((n, l) => n + l.length + 1, 0) + t.indent.length + 2;
  for (let c = 0; c < t.col; c++) at += w[c] + 3;
  at += left(cell, t.col);
  const range = select ? EditorSelection.range(at, at + cell.length) : EditorSelection.cursor(at + Math.min(t.offset, cell.length));
  return { text: lines.join('\n'), range };
}

function write(view, t, select = false) {
  const { text, range } = render(t, select);
  const effects = view.state.field(activeCell) ? editCell.of({ row: t.row, col: t.col, offset: t.offset, select }) : [];
  view.dispatch({ changes: { from: t.from, to: t.to, insert: text }, selection: range, effects, scrollIntoView: true, userEvent: 'input' });
}

function removeTable(view, t) {
  const to = Math.min(t.to + 1, view.state.doc.length);
  view.dispatch({ changes: { from: t.from, to }, selection: { anchor: t.from }, scrollIntoView: true, userEvent: 'delete' });
}

const blank = (t) => t.align.map(() => '');

/** A command on the table at the caret: `fn` changes it (returning 'remove' to delete it); false outside a table. */
const onTable = (fn, select) => (view) => {
  const t = current(view.state);
  if (!t) return false;
  if (fn(t) === 'remove') removeTable(view, t);
  else write(view, t, select);
  return true;
};

/** Tab: the next cell (a new row after the last one), its text selected so typing replaces it. */
export const nextCell = onTable((t) => {
  if (++t.col < t.align.length) return;
  t.col = 0;
  if (++t.row === t.rows.length) t.rows.push(blank(t));
}, true);

export const prevCell = onTable((t) => {
  if (--t.col >= 0) return;
  if (t.row === 0) t.col = 0;
  else [t.row, t.col] = [t.row - 1, t.align.length - 1];
}, true);

export const rowAbove = onTable((t) => {
  t.rows.splice(t.row, 0, blank(t));
  t.offset = 0;
});
export const rowBelow = onTable((t) => {
  t.rows.splice(++t.row, 0, blank(t));
  t.offset = 0;
});
export const deleteRow = onTable((t) => {
  if (t.rows.length === 1) return 'remove';
  t.rows.splice(t.row, 1);
  t.row = Math.min(t.row, t.rows.length - 1);
});
export const colLeft = onTable((t) => {
  for (const r of t.rows) r.splice(t.col, 0, '');
  t.align.splice(t.col, 0, '');
  t.offset = 0;
});
export const colRight = onTable((t) => {
  t.col++;
  for (const r of t.rows) r.splice(t.col, 0, '');
  t.align.splice(t.col, 0, '');
  t.offset = 0;
});
export const deleteCol = onTable((t) => {
  if (t.align.length === 1) return 'remove';
  for (const r of t.rows) r.splice(t.col, 1);
  t.align.splice(t.col, 1);
  t.col = Math.min(t.col, t.align.length - 1);
  t.offset = 0;
});
const alignCol = (a) => onTable((t) => void (t.align[t.col] = t.align[t.col] === a ? '' : a));

/**
 * Enter in a table goes down a row (adding one at the bottom); on an empty last row it leaves the table, dropping
 * the row. At the end of a `| a | b |` line outside a table it makes that line a header, with a row to fill in.
 */
export function tableEnter(view) {
  const t = current(view.state);
  if (t) {
    if (t.row > 0 && t.row === t.rows.length - 1 && t.rows[t.row].every((c) => !c)) {
      t.rows.pop();
      t.row--;
      const { text } = render(t);
      view.dispatch({ changes: { from: t.from, to: t.to, insert: `${text}\n` }, selection: { anchor: t.from + text.length + 1 }, scrollIntoView: true, userEvent: 'input' });
      return true;
    }
    if (++t.row === t.rows.length) t.rows.push(blank(t));
    t.offset = Infinity;
    write(view, t);
    return true;
  }
  const { state } = view;
  const { head, empty } = state.selection.main;
  const line = state.doc.lineAt(head);
  if (!empty || head !== line.to || !/^\s*\|.*\|\s*$/.test(line.text) || inCode(state, head)) return false;
  const cells = cellsOf(line.text);
  if (!cells.some((c) => c)) return false;
  const align = cells.map(() => '');
  write(view, { from: line.from, to: line.to, indent: line.text.match(/^\s*/)[0], rows: [cells, align.slice()], align, row: 1, col: 0, offset: 0 });
  return true;
}

/** Text copied from a spreadsheet (rows of tab-separated cells) as a markdown table, or null if it isn't that. */
export function tableFromTsv(text) {
  const lines = normalizeLineEndings(text).replace(/\n+$/, '').split('\n');
  const tabs = lines[0].split('\t').length;
  // Every line starting with a tab is indented text (nested bullets, code), not cells.
  if (lines.length < 2 || tabs < 2 || lines.every((l) => l.startsWith('\t')) || lines.some((l) => l.split('\t').length !== tabs)) return null;
  const rows = lines.map((l) => l.split('\t').map((c) => c.trim().replace(/[\\|]/g, '\\$&')));
  return render({ from: 0, indent: '', rows, align: rows[0].map(() => ''), row: 0, col: 0, offset: 0 }).text;
}

const tablePaste = EditorView.domEventHandlers({
  paste(e, view) {
    const { state } = view;
    const at = state.selection.main.from;
    const table = !state.readOnly && tableFromTsv(e.clipboardData?.getData('text/plain') ?? '');
    if (!table || current(state) || inCode(state, at)) return false;
    e.preventDefault();
    // Its own lines, a blank one above it, as /table does: markdown only reads a table that starts a block.
    const line = state.doc.lineAt(at);
    const before = state.sliceDoc(line.from, at).trim() ? '\n\n' : line.number > 1 && state.doc.line(line.number - 1).text.trim() ? '\n' : '';
    // A following paragraph without a blank line becomes another row, even if it contains no pipes.
    const tail = state.doc.lineAt(state.selection.main.to);
    const after = state.sliceDoc(state.selection.main.to, tail.to).trim() ? '\n\n' : '\n';
    const insert = `${before}${table}${after}`;
    view.dispatch(state.update({ changes: { from: at, to: state.selection.main.to, insert }, selection: { anchor: at + before.length + table.length + 1 }, scrollIntoView: true, userEvent: 'input.paste' }));
    return true;
  },
});

const TOOLS = [
  ['add_row_above', 'Add row above', '↑+', rowAbove],
  ['add_row_below', 'Add row below', '↓+', rowBelow],
  ['delete', 'Delete row', '−row', deleteRow],
  null,
  ['add_column_left', 'Add column left', '←+', colLeft],
  ['add_column_right', 'Add column right', '→+', colRight],
  ['delete', 'Delete column', '−col', deleteCol],
  null,
  ['format_align_left', 'Align column left', '⇤', alignCol('left')],
  ['format_align_center', 'Center column', '↔', alignCol('center')],
  ['format_align_right', 'Align column right', '⇥', alignCol('right')],
];

function toolbarDom(view) {
  const dom = document.createElement('div');
  dom.className = 'cm-table-tools';
  // Pages without the icon font (a shared note, the phone's editor) get short text instead.
  const icons = !!customElements.get('m3e-icon');
  for (const tool of TOOLS) {
    if (!tool) {
      dom.append(Object.assign(document.createElement('span'), { className: 'cm-table-tools-gap' }));
      continue;
    }
    const [icon, label, text, run] = tool;
    const b = Object.assign(document.createElement('button'), { type: 'button', title: label });
    b.setAttribute('aria-label', label);
    if (icons) b.append(Object.assign(document.createElement('m3e-icon'), { name: icon }));
    else b.textContent = text;
    // Keeps the editor focused, the caret (and the phone's keyboard) where it was.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      run(view);
      if (!view.state.field(activeCell)) view.focus();
    });
    dom.append(b);
  }
  return { dom };
}

function toolbarAt(state, old) {
  const node = !state.readOnly && tableNode(state, state.selection.main.head);
  if (node && !state.field(activeCell) && state.selection.main.from === node.to) return null;
  if (!node) return null;
  const pos = state.doc.lineAt(node.from).from;
  // The same tooltip object keeps its DOM rather than being rebuilt on every keystroke.
  return old?.pos === pos ? old : { pos, above: true, create: toolbarDom };
}

const toolbar = StateField.define({
  create: (state) => toolbarAt(state, null),
  update: (tip, tr) => (tr.docChanged || tr.selection ? toolbarAt(tr.state, tip) : tip),
  provide: (f) => showTooltip.from(f),
});

/** Whether the line ending at `pos` is a table's `--- | ---` still being typed: it reads as a table from its first dashes. */
export function unfinished(state, pos) {
  const table = tableNode(state, pos);
  return table?.to === pos && table.lastChild.name === 'TableDelimiter' && !/\|\s*$/.test(state.doc.lineAt(pos).text);
}

/** The line breaks text at the caret needs first, when the caret is right under a table (or at its very end). */
function gapUnder(state) {
  const { head, empty } = state.selection.main;
  const line = state.doc.lineAt(head);
  if (!empty || head !== line.to || state.readOnly || state.field(activeCell)) return '';
  if (unfinished(state, head) || state.field(typedRow) != null) return '';
  const end = line.length ? head : line.from - 1;
  return end > 0 && tableNode(state, end)?.to === end ? (line.length ? '\n\n' : '\n') : '';
}

const inserted = (tr) => {
  let text = '';
  tr.changes.iterChanges((_a, _b, _c, _d, t) => (text += t));
  return text;
};
/** Lines that all start with a pipe, and aren't a table of their own: more rows for the table above. */
const isRows = (text) => {
  const lines = text.trim().split('\n');
  return lines.every((l) => /^\s*\|/.test(l)) && !/^[\s|:-]*-[\s|:-]*$/.test(lines[1] ?? '');
};

/** Where the row being typed under a table by hand (`| 1 | 2 |`) starts, until the caret goes elsewhere. */
export const typedRow = StateField.define({
  create: () => null,
  update(from, tr) {
    if (!tr.docChanged) return tr.selection ? null : from;
    const { head } = tr.state.selection.main;
    const { from: line, text } = tr.state.doc.lineAt(head);
    if (from != null) return tr.changes.mapPos(from, -1) === line && /^\s*\|/.test(text) ? line : null;
    return tr.isUserEvent('input.type') && gapUnder(tr.startState) && isRows(inserted(tr)) ? line : null;
  },
});

// Markdown reads a line right under a table as another row, so the first letter typed there would jump into the table
// and take the caret with it. It gets a blank line first, and so does a paste. A row's `|` is meant for the table.
const typeUnder = [
  EditorState.transactionFilter.of((tr) => {
    const { head } = tr.startState.selection.main;
    let insert = (tr.isUserEvent('input.type') || tr.isUserEvent('input.paste')) && gapUnder(tr.startState);
    if (!insert) return tr;
    const text = inserted(tr);
    if (!text) return tr;
    if (!isRows(text)) insert = insert.slice(/^\n*/.exec(text)[0].length);
    else {
      insert = insert.slice(1);
      // Text right under the caret's line would become a row as well.
      const { doc } = tr.startState;
      const line = doc.lineAt(head);
      if (!text.endsWith('\n') && line.number < doc.lines && doc.line(line.number + 1).text.trim())
        return [tr, { changes: [{ from: head, insert }, { from: tr.changes.mapPos(head, 1), insert: '\n' }], sequential: true }];
    }
    return insert ? [tr, { changes: { from: head, insert }, sequential: true }] : tr;
  }),
  // Before an input method starts on a word: moving the text it's composing would cut the word off.
  EditorView.domEventHandlers({
    compositionstart(_e, view) {
      const insert = gapUnder(view.state);
      if (insert) view.dispatch({ ...view.state.replaceSelection(insert), userEvent: 'input' });
    },
  }),
];

export const tableEditing = [activeCell, typedRow, toolbar, tablePaste, typeUnder];
