// Notes: a Keep-style grid of cards, each opening fullscreen in the markdown editor, plus the Todos list.
// Notes are files in the vault on the NAS; saves carry the hash we last saw, so edits made elsewhere
// (Obsidian, the phone) are never silently overwritten.

import { Compartment } from '@codemirror/state';
import { copyText, cut, decodeLink, esc, fitMenu, folderOf, inlineHtml, normalizeLineEndings, tableCells } from './util.js';
import { backlinksHtml, mentionsHtml, onLinkMention } from './backlinks.js';
import { api, ApiError, setAccount, Unauthorized } from './api.js';
import { createEditor } from './editor.js';
import { liveSession, renderPeople, sendDraftDoc } from './live.js';
import { deferredEditorText } from './deferred-editor-text.js';
import { searchTerms } from './search-terms.js';
import { registry, onRegistryChange } from './plugin-api.js';
import { buzz } from './haptics.js';
import { askConfirm, askText, editTodo, pickFolder, pickFromList, pickVersion, shareNote, viewPdf } from './dialogs.js';
import { fillTemplate, templatesIn } from './templates.js';
import { newId, ownEntries, queue, unqueue, waiting } from './outbox.js';

const $ = (id) => document.getElementById(id);
const ic = (name, slot, more = '') => `<m3e-icon name="${esc(name)}"${slot ? ` slot="${slot}"` : ''}${more}></m3e-icon>`;

export const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'brown', 'gray'];
const SAVE_DELAY = 700;
// The open note is checked this often too, in case the live change stream is down.
const POLL_MS = 30_000;
const recentRevisions = new Map();
const draftPrefix = 'sink:account-unsaved:';
const draftKey = (path, owner = draftOwner) =>
  owner == null ? `sink:unsaved:${path}` : draftPrefix + JSON.stringify([owner, path]);
let draftOwner = null;
const newDraftPrefix = 'sink:new-draft:';
const newDraftKey = (id) => newDraftPrefix + JSON.stringify([draftOwner, id]);
const validDraftId = (id) => /^\d+-[a-z0-9]+$/.test(id ?? '');
const metaQueueKey = (owner) => 'sink:pending-meta:' + owner;
let metaWrites = Promise.resolve();
let metaRetry;

function pendingMeta(owner) {
  return new Map(JSON.parse(localStorage.getItem(metaQueueKey(owner)) ?? '[]'));
}

function savePendingMeta(owner, queue) {
  if (queue.size) localStorage.setItem(metaQueueKey(owner), JSON.stringify([...queue]));
  else localStorage.removeItem(metaQueueKey(owner));
}

function pendingLook(path) {
  if (draftOwner != null && path) {
    try {
      return pendingMeta(draftOwner).get(path);
    } catch {}
  }
}

function redrawPin(path) {
  renderGrid();
  if (path === screen.path && screen.editor) applyLook();
}

function serializeMeta(task) {
  const run = metaWrites.then(task);
  metaWrites = run.catch(() => {});
  return run;
}

const unreachable = (err) => err instanceof TypeError || (err instanceof ApiError && err.status >= 500);
const retryableMeta = (err) => unreachable(err) || (err instanceof ApiError && err.status === 409);
const isQueuedMeta = (changes) => Object.keys(changes).every((key) => key === 'pinned' || key === 'color');

function scheduleMetaRetry() {
  if (changes && !metaRetry) metaRetry = setTimeout(retryPendingMeta, POLL_MS);
}

async function sendQueuedMeta(owner, path, changes) {
  if (owner !== draftOwner) return;
  try {
    if (!(await writeMeta(path, changes, owner))) return;
  } catch (err) {
    if (retryableMeta(err) || err instanceof Unauthorized || (err instanceof ApiError && err.status === 412)) return;
    toast(err.message);
  }
  const queue = pendingMeta(owner);
  if (JSON.stringify(queue.get(path)) === JSON.stringify(changes)) {
    queue.delete(path);
    savePendingMeta(owner, queue);
    if ('pinned' in changes) redrawPin(path);
  }
}

function retryPendingMeta() {
  clearTimeout(metaRetry);
  metaRetry = null;
  const owner = draftOwner;
  if (owner == null) return;
  void serializeMeta(async () => {
    if (owner !== draftOwner) return;
    for (const [path, changes] of pendingMeta(owner)) {
      if (screen.path === path) await flush();
      await sendQueuedMeta(owner, path, changes);
    }
    if (pendingMeta(owner).size) scheduleMetaRetry();
  }).catch((err) => toast(err.message));
}

function changeMeta(path, changes, toggle = false) {
  const owner = draftOwner;
  return serializeMeta(async () => {
    if (owner !== draftOwner) return;
    if (owner == null || (!toggle && !isQueuedMeta(changes))) {
      if (toggle) changes = { pinned: !(screen.path === path ? screen.pinned : noteOf(path)?.pinned) };
      return writeMeta(path, changes);
    }
    const queue = pendingMeta(owner);
    if (toggle) {
      const pinned = queue.get(path)?.pinned ?? (screen.path === path ? screen.pinned : noteOf(path)?.pinned);
      changes = { pinned: !pinned };
    }
    const next = { ...queue.get(path), ...changes };
    queue.set(path, next);
    savePendingMeta(owner, queue);
    if ('pinned' in changes) redrawPin(path);
    await sendQueuedMeta(owner, path, next);
    if (pendingMeta(owner).has(path)) {
      toast('Pin or colour change will sync when connected');
      scheduleMetaRetry();
    }
  }).catch((err) => toast(err.message));
}

export function setDraftOwner(subject) {
  if (subject !== draftOwner) recentRevisions.clear();
  draftOwner = subject;
  setAccount(subject);
}

let toast = (msg) => console.log(msg);
let navigate = (hash) => (location.hash = hash);
// Opened by tapping a card (so Back can pop history) rather than from a link or a reload.
let openedInApp = false;
const openFromApp = (hash) => {
  // Split shows the grid beside the open note: going from card to card replaces the note in history, so closing
  // goes back to the grid rather than through every note looked at.
  if (openedInApp && noteIsOpen() && $('app').classList.contains('desk')) return location.replace(hash);
  openedInApp = true;
  navigate(hash);
};

export function initNotes(deps) {
  toast = deps.toast;
  navigate = deps.navigate ?? navigate;
}

const state = {
  notes: [],
  // PDFs filed in folders (the server's `files`), shown as cards among the notes; fileResults are a search's.
  files: [],
  fileResults: null,
  folders: [],
  folder: '',
  q: '',
  results: null,
  loaded: false,
};

const fileName = (path) => path.split('/').pop().replace(/(\.excalidraw)?\.md$/i, '');
export const folderHash = (folder) => (folder ? `#/notes/${folder.split('/').map(encodeURIComponent).join('/')}` : '#/notes');
// Sink's own attachments folder isn't somewhere you file notes.
const shownFolder = (f) => f !== 'attachments' && !f.startsWith('attachments/');
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
const childFolders = (parent) => state.folders.filter((f) => shownFolder(f) && folderOf(f) === parent).sort(byName);
const notesIn = (folder) => [...state.notes, ...state.files].filter((n) => n.path.startsWith(folder + '/')).length;
const isPdf = (path) => /\.pdf$/i.test(path ?? '');
const fileOf = (path) => state.files.find((f) => f.path === path);
export const noteHash = (path, line) => `#/n/${path.split('/').map(encodeURIComponent).join('/')}${line != null ? `?line=${line}` : ''}`;

// Kept, as making one takes far longer than using it, and every card has a time.
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const dayMonthYear = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
function relative(ts) {
  const d = new Date(ts);
  const mins = Math.round((Date.now() - ts) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (d.toDateString() === new Date().toDateString()) return clock.format(d);
  return (d.getFullYear() === new Date().getFullYear() ? dayMonth : dayMonthYear).format(d);
}

// ---------- grid ----------

let listing = null;
let listSeq = 0;
let listShown = 0;
export function loadNotes() {
  return (listing = listNotes());
}

async function listNotes() {
  const seq = ++listSeq;
  const searched = searchSeq;
  // "#tag" alone: exactly the notes tagged that, which the list itself tells.
  const tag = /^#([\p{L}\p{N}_/-]+)$/u.exec(state.q ?? '');
  try {
    // A search on screen runs again too: a note renamed, moved, restored or newly matching is in it like any other.
    const [{ notes, folders, files = [] }, found] = await Promise.all([api.notes(), state.results && !tag ? api.searchNotes(state.q) : null]);
    // A reply slower than a later one's is older than what's shown.
    if (seq < listShown) return;
    listShown = seq;
    state.notes = notes;
    state.files = files;
    state.folders = folders;
    state.loaded = true;
    if (searched === searchSeq) {
      if (state.results && tag) state.results = tagged(tag[1]);
      else if (found) [state.results, state.fileResults] = [found.items, found.files ?? []];
    }
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(`Can't load notes: ${err.message}`);
  }
  renderGrid();
  document.dispatchEvent(new CustomEvent('sink:notes'));
}

export function setFolder(folder) {
  state.folder = folder;
  renderGrid();
}

let searchSeq = 0;
/** Notes with this tag, or a nested one under it (#school also finds #school/maths). */
const tagged = (tag) => {
  const t = tag.toLowerCase();
  return state.notes.filter((n) => (n.tags ?? []).some((x) => x.toLowerCase() === t || x.toLowerCase().startsWith(t + '/')));
};

export async function setQuery(q) {
  state.q = q;
  // A note open beside the list (the wide layouts) follows the search.
  screen.editor?.setHighlight?.(searchTerms(q));
  const seq = ++searchSeq;
  state.fileResults = null;
  if (!q) {
    state.results = null;
    return renderGrid();
  }
  // "#tag" alone: exactly the notes tagged that, not every note that mentions the word.
  const tag = /^#([\p{L}\p{N}_/-]+)$/u.exec(q);
  if (tag) {
    if (!state.loaded) await loadNotes();
    if (seq !== searchSeq) return;
    state.results = tagged(tag[1]);
    return renderGrid();
  }
  try {
    const { items, files } = await api.searchNotes(q);
    if (seq === searchSeq) [state.results, state.fileResults] = [items, files ?? []];
  } catch (err) {
    toast(err.message);
  }
  if (seq === searchSeq) renderGrid();
}

/** Markdown excerpt as card text: checkboxes as boxes, markup stripped, a few lines. */
/**
 * A note's first lines as card HTML, formatted like the note: headings, nested list indents, checkboxes, numbered
 * lists, quotes and code blocks, plus inline formatting. Mirrors the Android card.
 */
const IMAGE_LINE = /^\s*(?:(?:!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\))\s*)+$/;

/** About how many characters fit on a card line: a guess at how many lines wrapped text takes. */
const LINE_CHARS = 30;

/**
 * At most about `lines` lines: text is clamped (ending in …) to what's left, and a table, quote or code block that
 * doesn't fit whole is left out with everything after it, so a card never ends half way through one.
 */
function excerptHtml(text, lines = 8) {
  // Each line as { group, cost, html(clamp) }; the lines of one table, quote or code block share a group.
  const items = [];
  let group = 0;
  let kind = null;
  const add = (k, cost, html) => {
    if (!k || k !== kind) group++;
    kind = k;
    items.push({ group, cost, html });
  };
  const cost = (s) => Math.max(1, Math.ceil(s.length / LINE_CHARS));
  const clamped = (html) => (n) => `<span class="cl" style="--clamp:${n}">${html}</span>`;
  let fenced = false;
  for (const raw of (text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      if (fenced) kind = null;
      continue;
    }
    if (fenced) {
      if (raw.trim()) add('code', 1, () => `<span class="ln code">${esc(raw)}</span>`);
      continue;
    }
    if (!raw.trim() || /^%%/.test(raw) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(raw) || IMAGE_LINE.test(raw)) {
      kind = null;
      continue;
    }
    // Tabs, or every two spaces, are one level of nesting.
    const lead = /^[\t ]*/.exec(raw)[0];
    const depth = Math.min(4, [...lead].reduce((d, c) => d + (c === '\t' ? 2 : 1), 0) >> 1);
    const indent = depth ? ` style="--depth:${depth}"` : '';
    const l = raw.slice(lead.length);
    // Table rows as their cells, spaced out; the |---| line under the header is dropped.
    if (/^\|.*\|\s*$/.test(l)) {
      if (/^\|[\s:|-]+\|\s*$/.test(l)) continue;
      const cells = tableCells(l).map((c) => `<span>${inlineHtml(c)}</span>`);
      add('table', 1, () => `<span class="ln tr">${cells.join('')}</span>`);
      continue;
    }
    const task = /^[-*+]\s+\[(.)\]\s+(.*)$/.exec(l);
    if (task) {
      const text = clamped(inlineHtml(task[2]));
      add(null, cost(task[2]), (n) => `<span class="ln task${task[1] === ' ' ? '' : ' done'}"${indent}>${ic(task[1] === ' ' ? 'check_box_outline_blank' : 'check_box')}${text(n)}</span>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(l);
    if (heading) {
      const text = clamped(inlineHtml(heading[2]));
      add(null, cost(heading[2]), (n) => `<span class="ln h h${Math.min(heading[1].length, 3)}">${text(n)}</span>`);
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(l);
    if (quote) {
      // Callout header `[!tip] Title` reads as just the title (or the type when there isn't one).
      const body = quote[1].replace(/^\[!(\w+)\][+-]?\s*(.*)$/, (_, type, title) => title || type[0].toUpperCase() + type.slice(1));
      const text = clamped(inlineHtml(body));
      if (body.trim()) add('quote', cost(body), (n) => `<span class="ln quote"${indent}>${text(n)}</span>`);
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(l);
    const numbered = /^(\d+[.)])\s+(.*)$/.exec(l);
    const [mark, rest] = bullet ? ['•', bullet[1]] : numbered ? [numbered[1], numbered[2]] : [null, l];
    const text = clamped(inlineHtml(rest));
    add(null, cost(rest), (n) => (mark ? `<span class="ln li"${indent}><span class="mk">${esc(mark)}</span>${text(n)}</span>` : `<span class="ln"${indent}>${text(n)}</span>`));
  }
  const out = [];
  let left = lines;
  for (let i = 0, j; i < items.length && left > 0; i = j) {
    for (j = i; j < items.length && items[j].group === items[i].group; ) j++;
    const run = items.slice(i, j);
    if (run.length > 1 && run.reduce((sum, it) => sum + it.cost, 0) > left) break;
    for (const it of run) {
      out.push(it.html(left));
      left -= it.cost;
    }
  }
  return out.join('');
}

/**
 * A search hit's snippet (matches in [brackets], from SQLite) formatted like a card excerpt, matches highlighted.
 * Brackets that are markdown (task boxes, callouts, [[links]], [text](url)) aren't read as matches.
 */
function snippetHtml(n) {
  // A table row the snippet cuts off part way would show as raw pipes.
  const [first, ...rest] = n.snippet
    .replace(/(?<![-*+] |(?<!\[)\[)\[(?!!)([^[\]\n]+)\](?!\(|\](?!\]))/g, '\u0003$1\u0004')
    .replace(/\n\s*\|[^\n]*[^|\s]$/, '')
    .split('\n');
  const plain = first.replace(/[\u0003\u0004]/g, '').replace(/^#+\s*/, '').trim();
  return excerptHtml((plain === n.title ? rest : [first, ...rest]).join('\n')).replace(/\u0003/g, '<mark>').replace(/\u0004/g, '</mark>');
}

/**
 * Clamped excerpt text ends on a whole word ("labore…"); the browser's own ellipsis falls wherever the line runs out
 * ("labore e…", "labore …"). Plain text only: formatted lines keep the browser's.
 */
let fontsWait = null;
function trimClamped(...roots) {
  // Measured with a fallback font, the cut would land differently from load to load: wait until the fonts are in.
  if (document.fonts.status !== 'loaded') {
    fontsWait ??= document.fonts.ready.then(() => {
      const { roots } = fontsWait;
      fontsWait = null;
      if ($('notes').clientWidth) trimClamped(...roots);
      else for (const root of roots) root.drawn = '';
    });
    (fontsWait.roots ??= []).push(...roots);
    return;
  }
  // Every line takes each step together: measuring one after changing another would lay the whole grid out again.
  const over = (el) => el.scrollHeight > el.clientHeight + 1;
  const cut = (c, n) => (c.el.textContent = c.words.slice(0, n).join(' ').replace(/[\s,.;:–—-]+$/, '') + '…');
  const cuts = roots
    .flatMap((root) => [...root.querySelectorAll('.cl')])
    .filter((el) => !el.children.length && over(el))
    .map((el) => ({ el, words: el.textContent.split(' '), lo: 1 }));
  for (const c of cuts) c.hi = c.words.length - 1;
  for (let left; (left = cuts.filter((c) => c.lo < c.hi)).length; ) {
    for (const c of left) cut(c, (c.mid = (c.lo + c.hi + 1) >> 1));
    for (const c of left) c.over = over(c.el);
    for (const c of left) c.over ? (c.hi = c.mid - 1) : (c.lo = c.mid);
  }
  for (const c of cuts) cut(c, c.lo);
}

function cardHtml(n) {
  const board = /\.excalidraw\.md$/i.test(n.path);
  const folder = folderOf(n.path);
  const body = n.snippet ? snippetHtml(n) : excerptHtml(n.excerpt);
  // A note with no heading is named after its first line (Keep-style); showing both would repeat it.
  const firstLine = (n.excerpt ?? '').trimStart().split('\n')[0];
  const showTitle = board || n.snippet || n.title !== fileName(n.path) || !firstLine.startsWith(n.title);
  return `
<article class="note-card${n.color ? ` c-${n.color}` : ''}" data-path="${esc(n.path)}" tabindex="0" draggable="true">
  ${n.image && !n.snippet ? `<img class="note-image" src="${esc(api.attachmentUrl(n.image))}" alt="" loading="lazy" draggable="false">` : ''}
  ${n.pinned ? `<span class="pin" title="Pinned">${ic('push_pin', '', ' filled')}</span>` : ''}
  ${showTitle ? `<h3 class="note-title">${board ? ic('draw') : ''}${esc(n.title)}</h3>` : ''}
  ${board ? '' : `<div class="note-body">${body}</div>`}
  <div class="note-foot">
    ${folder && folder !== state.folder ? `<span class="note-folder">${ic('folder')}${esc(folder)}</span>` : ''}
    ${n.private ? `<span class="note-tag" title="Hidden from AI assistants">${ic('lock')}</span>` : ''}
    ${(n.tags ?? []).slice(0, 3).map((t) => `<span class="note-tag">#${esc(t)}</span>`).join('')}
    <span class="note-time">${relative(n.mtime)}</span>
  </div>
</article>`;
}

function pdfCardHtml(f) {
  const folder = folderOf(f.path);
  // Page one rather than its text; a search shows where it matched instead.
  const body = f.snippet ? snippetHtml(f) : '';
  return `
<article class="note-card pdf-card" data-path="${esc(f.path)}" tabindex="0" draggable="true">
  ${f.snippet ? '' : `<img class="note-image pdf-page" src="${esc(api.thumbnailUrl(f.path, f.mtime))}" alt="" loading="lazy" draggable="false">`}
  <h3 class="note-title">${ic('picture_as_pdf')}${esc(f.title)}</h3>
  ${body ? `<div class="note-body">${body}</div>` : ''}
  <div class="note-foot">
    ${folder && folder !== state.folder ? `<span class="note-folder">${ic('folder')}${esc(folder)}</span>` : ''}
    <span class="note-time">${relative(f.mtime)}</span>
  </div>
</article>`;
}

const openPdf = (path) => viewPdf({ title: fileOf(path)?.title ?? path.split('/').pop(), url: api.fileUrl(path), name: path.split('/').pop() });

// An image that's gone (or not an image after all) leaves the card as it would be without one, until the next draw.
document.addEventListener(
  'error',
  (e) => {
    if (!e.target.matches?.('.note-image')) return;
    e.target.closest('.note-card').drawn = '';
    e.target.remove();
  },
  true,
);

// Each card spans as many 2px grid rows as it is tall (margin included); re-measured when an image loads or the
// column width changes.
// The margin is read once per batch: reading it after each write would force a style recalc per card.
const cardSizes = new ResizeObserver((entries) => {
  const margin = parseFloat(getComputedStyle(entries[0].target).marginBottom);
  for (const { target, borderBoxSize } of entries) {
    // Hidden with the page: its span keeps the place for when it's back.
    if (!borderBoxSize[0].blockSize) continue;
    target.style.gridRowEnd = `span ${Math.ceil((borderBoxSize[0].blockSize + margin) / 2)}`;
  }
  $('notes').style.minHeight = '';
});

// Thousands of cards take seconds to draw, so only the FIRST are; MORE follow as the end of them comes near (and up to
// FILL without waiting for that, so an ordinary grid is soon whole).
const FIRST = 60;
const MORE = 30;
const FILL = 300;
let drawn = FIRST;
// What the grid shows, drawn or not: [[grid, notes], …].
let cardLists = [];
let shownCards = new Set();
let shownList = null;
let gridWidth = 0;
// A card to focus once it's drawn.
let focusNext = null;

/** Brings the cards on the page in line with `cardLists`, leaving those that would look the same alone. */
function drawCards({ more = false } = {}) {
  const visible = $('notes').clientWidth;
  gridWidth = visible || gridWidth;
  const fresh = [];
  let left = drawn;
  for (const [grid, notes] of cardLists) {
    const old = new Map([...grid.children].map((card) => [card.dataset.path, card]));
    const cards = notes.slice(0, left).map((n) => {
      const card = old.get(n.path);
      if (more && card) return card;
      // Its text is cut to fit the width.
      const html = `${isPdf(n.path) ? pdfCardHtml(n) : cardHtml(n)}<!--${gridWidth}-->`;
      if (card?.drawn === html) {
        card.classList.remove('enter');
        return card;
      }
      const box = document.createElement('div');
      box.innerHTML = html;
      const made = box.firstElementChild;
      // Out of sight nothing can be measured: drawn again once it's shown.
      made.drawn = visible ? html : '';
      fresh.push(made);
      return made;
    });
    left -= cards.length;
    const keep = new Set(cards);
    for (const card of old.values()) {
      if (keep.has(card)) continue;
      cardSizes.unobserve(card);
      card.remove();
    }
    let at = grid.firstElementChild;
    for (const card of cards) {
      if (card === at) at = at.nextElementSibling;
      else grid.insertBefore(card, at);
      card.classList.toggle('open', card.dataset.path === screen.path);
    }
  }
  trimClamped(...fresh);
  // Cards that weren't in the grid before pop in, one after another; the ones already there stay put, so a live change
  // or a keystroke in search doesn't make the whole grid flash.
  let i = 0;
  for (const card of fresh) {
    if (!shownCards.has(card.dataset.path)) {
      card.style.setProperty('--i', Math.min(i++, 14));
      card.classList.add('enter');
    }
    cardSizes.observe(card);
  }
  if (!fresh.length) $('notes').style.minHeight = '';
  // Observed anew, it reports where it is now.
  moreCards.disconnect();
  if (cardLists.some(([grid, notes]) => grid.childElementCount < notes.length)) moreCards.observe($('notes-more'));
}

// The text was cut to fit the old width.
let resized;
const gridSize = new ResizeObserver(() => {
  clearTimeout(resized);
  resized = setTimeout(() => ![0, gridWidth].includes($('notes').clientWidth) && renderGrid(), 200);
});

const moreCards = new IntersectionObserver((entries) => {
  // One callback can carry several changes, oldest first.
  const { isIntersecting } = entries.at(-1);
  if (!$('notes').clientWidth) return;
  const active = document.activeElement;
  if (noteIsOpen() || (active && active !== document.body && !active.closest('#note-screen'))) focusNext = null;
  if (!isIntersecting && !focusNext && drawn >= FILL) return;
  drawn += MORE;
  drawCards({ more: true });
  if (focusNext) focusCard(focusNext);
});

/** The browser's own find and print only know what's on the page. */
function drawAll() {
  if (!$('notes').clientWidth || noteIsOpen() || drawn === Infinity) return;
  drawn = Infinity;
  drawCards({ more: true });
}
window.addEventListener('beforeprint', drawAll);
window.addEventListener('keydown', (e) => {
  if (e.key === 'F3' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) drawAll();
});

function focusCard(path) {
  const cards = document.querySelectorAll('#notes-pinned .note-card, #notes-grid .note-card');
  const card = [...cards].find((c) => c.dataset.path === path);
  focusNext = !card && shownCards.has(path) ? path : null;
  card?.focus({ preventScroll: true });
}

function renderGrid() {
  const root = $('notes');
  if (!root) return;
  // The sidebar stays visible in Trash and the other views.
  renderFolderTree();
  renderTagList();
  if (root.hidden) return;
  // Search always covers everything. Browsing can leave filed notes to their own folders: home shows only loose
  // notes, and a folder only its own (subfolders have their tiles), like Drive.
  const inFolder = (n) =>
    state.results
      ? !state.folder || n.path.startsWith(state.folder + '/')
      : prefs.hideFoldered
        ? folderOf(n.path) === state.folder
        : !state.folder || n.path.startsWith(state.folder + '/');
  let queue;
  try {
    if (draftOwner != null) queue = pendingMeta(draftOwner);
  } catch {}
  const list = (state.results ?? state.notes).filter(inFolder).map((n) => {
    const pinned = queue?.get(n.path)?.pinned;
    return pinned === undefined ? n : { ...n, pinned };
  });
  const docs = (state.results ? (state.fileResults ?? []) : state.files).filter(inFolder);

  renderFolderBar();
  renderDrafts();
  renderRecentStrip();

  const pinned = state.results ? [] : list.filter((n) => n.pinned);
  // PDFs go in among the notes by date; after them in search results.
  const others = state.results ? [...list, ...docs] : [...list.filter((n) => !n.pinned), ...docs].sort((a, b) => b.mtime - a.mtime);
  $('notes-pinned-head').hidden = !pinned.length;
  $('notes-others-head').hidden = !pinned.length || !others.length;
  const focused = document.activeElement?.closest('#notes-pinned .note-card, #notes-grid .note-card')?.dataset.path;
  // New cards have no height until they're measured. The same list keeps its place meanwhile; another starts at the top.
  const showing = JSON.stringify([state.folder, state.q]);
  root.style.minHeight = showing === shownList && list.length + docs.length ? `${root.offsetHeight}px` : '';
  if (showing !== shownList) drawn = FIRST;
  shownList = showing;
  cardLists = [
    [$('notes-pinned'), pinned],
    [$('notes-grid'), others],
  ];
  drawCards();
  shownCards = new Set([...pinned, ...others].map((n) => n.path));
  if (focused && !document.activeElement?.closest('.note-card')) focusCard(focused);

  const empty = state.loaded && !list.length && !docs.length;
  $('notes-empty').hidden = !empty;
  if (empty) {
    $('notes-empty-title').textContent = state.q
      ? 'Nothing matches'
      : state.folder
        ? 'Nothing in here yet'
        : prefs.hideFoldered && state.notes.length
          ? 'Everything’s filed away'
          : 'No notes yet';
    $('notes-empty-body').textContent = state.q
      ? `No notes mention “${state.q}”.`
      : state.folder
        ? 'Notes you take here, or drag onto this folder, land in it. So do PDFs you drop here.'
        : prefs.hideFoldered && state.notes.length
          ? 'Your notes are in the folders above. New notes you take here stay on this page.'
          : 'Take a note above. It saves as a markdown file in your notes folder.';
  }
}

/** New notes this tab is keeping until they have a file, newest first. */
export const newDrafts = () =>
  ownEntries(sessionStorage, newDraftPrefix, draftOwner)
    .filter(([id]) => validDraftId(id) && readNewDraft(id))
    .map(([id, draft]) => ({ id, ...draft, at: Number(id.split('-')[0]) }))
    .sort((a, b) => b.at - a.at);

function renderDrafts() {
  const section = $('notes-drafts');
  const drafts = newDrafts();
  section.hidden = !drafts.length;
  $('draft-links').innerHTML = drafts
    .map(({ id, folder, text }) =>
      `<m3e-button variant="tonal" size="small" data-draft-route="${esc(draftHash(folder, id))}">Resume: ${esc(cut(draftTitle(text), 60) || 'Untitled')}</m3e-button>`,
    ).join('');
}

// ---------- folders ----------

/** Breadcrumb, this folder's actions, and tiles for the folders inside it. */
function renderFolderBar() {
  // Only when the folder changes: rebuilt, these have no height for a moment, and a page scrolled to its end would jump.
  if ($('folder-crumbs').folder !== state.folder) {
    $('folder-crumbs').folder = state.folder;
    // The title already names this folder; the crumbs are the way back up (and places to drop a note).
    const parts = state.folder ? state.folder.split('/') : [];
    const item = (path, label, icon, current) =>
      `<m3e-breadcrumb-item data-crumb="${esc(path)}" data-drop-folder="${esc(path)}"${current ? ' current="page"' : ''}>${ic(icon, 'icon')}${esc(label)}</m3e-breadcrumb-item>`;
    // Only the way back up: the title names the folder you're in, so it isn't repeated as a last crumb.
    $('folder-crumbs').innerHTML =
      item('', 'Notes', 'home', false) + parts.slice(0, -1).map((name, i) => item(parts.slice(0, i + 1).join('/'), name, 'folder', false)).join('');
    $('folder-crumbs').hidden = !parts.length;
    const btn = (act, icon, label) =>
      `<m3e-icon-button data-folder-act="${act}" aria-label="${label}" title="${label}">${ic(icon)}</m3e-icon-button>`;
    $('folder-actions').innerHTML = state.folder
      ? btn('new', 'create_new_folder', 'New folder here') +
        btn('rename', 'drive_file_rename_outline', 'Rename folder') +
        btn('move', 'drive_file_move', 'Move folder') +
        btn('delete', 'delete', 'Delete folder')
      : btn('new', 'create_new_folder', 'New folder');
  }

  const children = state.results ? [] : childFolders(state.folder);
  $('folder-tiles').innerHTML = children
    .map((f) => {
      const n = notesIn(f);
      return `<a class="folder-tile" href="${folderHash(f)}" data-drop-folder="${esc(f)}">
  ${ic('folder')}<span class="folder-name">${esc(f.split('/').pop())}</span><span class="folder-count">${n || ''}</span></a>`;
    })
    .join('');
  $('folder-tiles').hidden = $('folder-tiles-head').hidden = !children.length;
}

/** "Hide notes in folders from the home grid": home then shows only loose notes; folders hold the rest. */
export const prefs = {
  get hideFoldered() {
    try {
      return localStorage.getItem('sink:hide-foldered') === '1';
    } catch {
      return false;
    }
  },
  set hideFoldered(on) {
    try {
      localStorage.setItem('sink:hide-foldered', on ? '1' : '0');
    } catch {}
    renderGrid();
  },
};

// ---------- recents ----------

/** When this browser last opened each note (path -> ms), for home's Recent row. Kept per device. */
const opened = {
  read() {
    try {
      return JSON.parse(localStorage.getItem('sink:opened') ?? '{}');
    } catch {
      return {};
    }
  },
  write(map) {
    try {
      // The 300 most recent are plenty; the Recent row shows 8.
      const top = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 300);
      localStorage.setItem('sink:opened', JSON.stringify(Object.fromEntries(top)));
    } catch {}
  },
  touch(path) {
    const map = this.read();
    map[path] = Date.now();
    this.write(map);
  },
  rename(from, to) {
    const map = this.read();
    if (from === to || !(from in map)) return;
    map[to] = map[from];
    delete map[from];
    this.write(map);
  },
};

/** Whether the Recent row on home is folded away; remembered per device. */
const recentPrefs = {
  get shut() {
    try {
      return localStorage.getItem('sink:recent-shut') === '1';
    } catch {
      return false;
    }
  },
  set shut(on) {
    try {
      localStorage.setItem('sink:recent-shut', on ? '1' : '0');
    } catch {}
  },
};

/**
 * Home's Recent row: the notes you opened here or edited anywhere lately, as preview cards, like Drive's suggested
 * files. Only on home, not in folders or search.
 */
function renderRecentStrip() {
  const root = $('notes-recent');
  if (!root) return;
  // Once there are enough notes for it to save scrolling, or whenever home leaves some out (filed away in folders):
  // then it's the quickest way back to them.
  const hidden = prefs.hideFoldered && state.notes.some((n) => n.path.includes('/'));
  const show = !state.folder && !state.results && (state.notes.length > 6 || hidden);
  root.hidden = !show;
  if (!show) return;
  const opens = opened.read();
  // Pinned notes have their own row just below; here they'd read as duplicates.
  const items = state.notes
    .filter((n) => !n.pinned)
    .map((n) => {
      const o = opens[n.path] ?? 0;
      return { n, at: Math.max(o, n.mtime), how: o > n.mtime ? 'opened' : 'edited' };
    })
    .sort((a, b) => b.at - a.at)
    .slice(0, 8);
  const shut = recentPrefs.shut;
  const board = (n) => /\.excalidraw\.md$/i.test(n.path);
  const html = `<button type="button" class="recent-toggle" data-recent-toggle aria-expanded="${!shut}">${ic('expand_more')}<h2>Recent</h2></button>
${
  shut
    ? ''
    : `<div class="recent-row">${items
        .map(
          ({ n, at, how }) => `<a class="recent-card${n.color ? ` c-${n.color}` : ''}" href="${noteHash(n.path)}">
  <span class="recent-card-head">${ic(board(n) ? 'draw' : 'description')}<span class="recent-title">${esc(n.title)}</span></span>
  <span class="recent-preview">${board(n) ? `<span class="recent-board">${ic('draw')}</span>` : excerptHtml(n.excerpt, 4)}</span>
  <span class="recent-foot">You ${how} · ${esc(relative(at))}</span></a>`,
        )
        .join('')}</div>`
}<!--${$('notes').clientWidth}-->`;
  if (root.drawn === html) return;
  root.innerHTML = root.drawn = html;
  trimClamped(root);
  root.classList.toggle('shut', shut);
}

document.addEventListener('click', (e) => {
  if (!e.target.closest?.('[data-recent-toggle]')) return;
  recentPrefs.shut = !recentPrefs.shut;
  renderRecentStrip();
});

const openFolders = new Set(
  (() => {
    try {
      return JSON.parse(localStorage.getItem('sink:open-folders') ?? '[]');
    } catch {
      return [];
    }
  })(),
);
const saveOpen = () => {
  try {
    localStorage.setItem('sink:open-folders', JSON.stringify([...openFolders]));
  } catch {}
};

/** The sidebar's folder tree (desktop). Folders open to show their children; the current one's parents stay open. */
/** The sidebar's tags, most used first; clicking one searches for it (#tag). */
function renderTagList() {
  const box = $('nav-tags');
  if (!box) return;
  const counts = new Map();
  for (const n of state.notes) for (const t of n.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20);
  box.hidden = $('nav-tags-head').hidden = !top.length;
  const current = /^#(.+)$/.exec(state.q ?? '')?.[1]?.toLowerCase();
  box.innerHTML = top
    .map(
      ([t, n]) =>
        `<a class="nav-item tag-item${current === t.toLowerCase() ? ' active' : ''}" href="#/notes" data-tag="${esc(t)}">${ic('tag')}<span>${esc(t)}</span><b class="count">${n}</b></a>`,
    )
    .join('');
}

export function renderFolderTree() {
  const box = $('nav-folders');
  if (!box) return;
  if (state.folder) state.folder.split('/').slice(0, -1).forEach((_, i, a) => openFolders.add(a.slice(0, i + 1).join('/')));
  const rows = [];
  const walk = (parent, depth) => {
    for (const f of childFolders(parent)) {
      const kids = childFolders(f).length > 0;
      const isOpen = openFolders.has(f);
      const here = state.folder === f && location.hash.startsWith('#/notes');
      rows.push(`<div class="tree-row" style="--depth:${depth}">
  <button class="tree-twisty${kids ? '' : ' leaf'}" data-toggle="${esc(f)}" aria-label="${isOpen ? 'Collapse' : 'Expand'}" ${kids ? '' : 'tabindex="-1"'}>${ic(isOpen ? 'expand_more' : 'chevron_right')}</button>
  <a class="nav-item tree-item${here ? ' active' : ''}" href="${folderHash(f)}" data-drop-folder="${esc(f)}">${ic(here ? 'folder_open' : 'folder')}<span>${esc(f.split('/').pop())}</span><b class="count">${notesIn(f) || ''}</b></a>
</div>`);
      if (kids && isOpen) walk(f, depth + 1);
    }
  };
  walk('', 0);
  box.innerHTML = rows.join('') || '<p class="nav-empty">Folders you make show up here.</p>';
}

/** "New → Todo": asks for it and adds it to Todo.md, wherever you are. */
export async function quickTodo() {
  const text = await askText({ title: 'New todo', label: 'Todo', action: 'Add' });
  if (!text) return;
  try {
    toast(addedMessage(await addTodo({ text, natural: true })));
    if (!$('todos').hidden) loadTodos();
  } catch (err) {
    toast(err.message);
  }
}

export const newFolderHere = (parent) => newFolder(parent);

async function newFolder(parent) {
  const name = await askText({ title: parent ? `New folder in ${parent.split('/').pop()}` : 'New folder', action: 'Create' });
  if (!name) return;
  const path = parent ? `${parent}/${name}` : name;
  try {
    await api.createFolder(path);
    await loadNotes();
    navigate(folderHash(path));
  } catch (err) {
    toast(err.status === 400 ? 'Folder names can’t start with a dot or contain # ^ [ ] \\ : * ? " < > |' : err.message);
  }
}

async function moveFolderTo(folder, to) {
  if (to === folder) return;
  try {
    const { path } = await api.moveNote(folder, to);
    const move = (paths, to) => {
      for (const p of paths) if (p.startsWith(folder + '/')) to(p, path + p.slice(folder.length));
    };
    move([...recentRevisions.keys()], repathRevision);
    move(ownEntries(localStorage, draftPrefix, draftOwner).map(([p]) => p), moveUnsaved);
    move(Object.keys(opened.read()), (from, to) => opened.rename(from, to));
    await loadNotes();
    if (state.folder === folder || state.folder.startsWith(folder + '/')) navigate(folderHash(path + state.folder.slice(folder.length)));
    return path;
  } catch (err) {
    toast(err.status === 409 ? `There's already a folder called “${to.split('/').pop()}” there` : err.message);
  }
}

async function renameFolder(folder) {
  const name = await askText({ title: 'Rename folder', value: folder.split('/').pop(), action: 'Rename' });
  if (!name) return;
  const parent = folderOf(folder);
  await moveFolderTo(folder, parent ? `${parent}/${name}` : name);
}

async function moveFolder(folder) {
  const dest = await pickFolder({
    title: `Move “${folder.split('/').pop()}” to…`,
    folders: state.folders.filter(shownFolder),
    current: folderOf(folder),
    exclude: folder,
    createFolder: (path) => api.createFolder(path),
  });
  if (dest === null) return;
  const name = folder.split('/').pop();
  await moveFolderTo(folder, dest ? `${dest}/${name}` : name);
}

/** Folders go to the trash whole; Undo brings the whole folder back. */
async function deleteFolder(folder) {
  const n = notesIn(folder);
  // A note open from it (Split) goes with everything typed, or that would come back as a conflict copy.
  await flush();
  try {
    const { trashed_to } = await api.trashNote(folder);
    navigate(folderHash(folderOf(folder)));
    await loadNotes();
    toast(`Moved “${folder.split('/').pop()}”${n ? ` and ${n === 1 ? 'its note' : `its ${n} notes`}` : ''} to trash`, {
      action: 'Undo',
      duration: 8000,
      onAction: async () => {
        try {
          const back = await api.restoreNote(trashed_to);
          await loadNotes();
          navigate(folderHash(back.path));
        } catch (err) {
          toast(`Couldn't restore: ${err.message}`);
        }
      },
    });
  } catch (err) {
    toast(err.message);
  }
}

/** Files PDFs in `folder`. Anything else is left out: only PDFs show among the notes. */
export async function uploadPdfs(files, folder = state.folder) {
  const pdfs = files.filter((f) => f.type === 'application/pdf' || isPdf(f.name));
  if (!pdfs.length) return void (files.length && toast('Only PDFs can be added to a folder'));
  let done = 0;
  for (const f of pdfs) {
    try {
      await api.attach(f, folder);
      done++;
    } catch (err) {
      toast(`Couldn't add ${f.name}: ${err.message}`);
    }
  }
  if (!done) return;
  await loadNotes();
  toast(`Added ${done === 1 ? `“${pdfs[0].name}”` : `${done} PDFs`} to ${folder ? folder.split('/').pop() : 'Notes'}`);
}

/** The New menu's "PDF": pick files to add to the folder on screen. */
export function pickPdfs(folder = state.folder) {
  const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'application/pdf,.pdf', multiple: true });
  input.onchange = () => uploadPdfs([...input.files], folder);
  input.click();
}

/** Moves a note into `folder` keeping its file name. Returns the new path. */
async function moveNoteTo(path, folder) {
  if (folderOf(path) === folder) return path;
  const to = (folder ? folder + '/' : '') + path.split('/').pop();
  try {
    const moved = await api.moveNote(path, to);
    repathRevision(path, moved.path);
    moveUnsaved(path, moved.path);
    opened.rename(path, moved.path);
    return moved.path;
  } catch (err) {
    toast(err.status === 409 ? `A note called “${fileName(path)}” is already in ${folder || 'Notes'}` : err.message);
    return null;
  }
}

function wireFolders() {
  $('folder-crumbs').addEventListener('click', (e) => {
    const item = e.target.closest('[data-crumb]');
    if (item && !item.hasAttribute('current')) navigate(folderHash(item.dataset.crumb));
  });
  $('folder-actions').addEventListener('click', (e) => {
    const act = e.target.closest('[data-folder-act]')?.dataset.folderAct;
    const f = state.folder;
    if (act === 'new') newFolder(f);
    if (act === 'rename') renameFolder(f);
    if (act === 'move') moveFolder(f);
    if (act === 'delete') deleteFolder(f);
  });
  $('nav-folder-new')?.addEventListener('click', () => newFolder(''));
  $('nav-folders')?.addEventListener('click', (e) => {
    const t = e.target.closest('[data-toggle]');
    if (!t) return;
    e.preventDefault();
    const f = t.dataset.toggle;
    openFolders.has(f) ? openFolders.delete(f) : openFolders.add(f);
    saveOpen();
    renderFolderTree();
  });

  // PDFs dragged in from the computer: into the folder they're dropped on, or the one on screen.
  const fileTarget = (e) =>
    e.dataTransfer?.types.includes('Files') && !$('notes').hidden ? (e.target.closest?.('[data-drop-folder]') ?? e.target.closest?.('#notes')) : null;
  document.addEventListener('dragover', (e) => {
    const t = fileTarget(e);
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    document.querySelectorAll('.drop-over').forEach((el) => el !== t && el.classList.remove('drop-over'));
    t.classList.add('drop-over');
  });
  document.addEventListener('dragleave', (e) => !e.relatedTarget && document.querySelectorAll('.drop-over').forEach((el) => el.classList.remove('drop-over')));
  document.addEventListener('drop', (e) => {
    const t = fileTarget(e);
    if (!t) return;
    e.preventDefault();
    t.classList.remove('drop-over');
    uploadPdfs([...e.dataTransfer.files], t.dataset.dropFolder ?? state.folder);
  });

  // Drag a card onto a folder (a tile, the sidebar, or the breadcrumb) to file it there.
  document.addEventListener('dragstart', (e) => {
    const card = e.target.closest?.('.note-card');
    if (!card) return;
    e.dataTransfer.setData('text/x-sink-note', card.dataset.path);
    e.dataTransfer.effectAllowed = 'move';
    document.body.classList.add('dragging-note');
  });
  document.addEventListener('dragend', () => {
    document.body.classList.remove('dragging-note');
    document.querySelectorAll('.drop-over').forEach((el) => el.classList.remove('drop-over'));
  });
  const target = (e) => (e.dataTransfer?.types.includes('text/x-sink-note') ? e.target.closest?.('[data-drop-folder]') : null);
  document.addEventListener('dragover', (e) => {
    const t = target(e);
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    document.querySelectorAll('.drop-over').forEach((el) => el !== t && el.classList.remove('drop-over'));
    t.classList.add('drop-over');
  });
  document.addEventListener('drop', async (e) => {
    const t = target(e);
    if (!t) return;
    e.preventDefault();
    t.classList.remove('drop-over');
    const path = e.dataTransfer.getData('text/x-sink-note');
    const folder = t.dataset.dropFolder;
    // The open note moves the way its own folder menu moves it, so the editor and address follow.
    if (path === screen.path) return moveOpenNote(folder);
    const moved = await moveNoteTo(path, folder);
    if (moved && moved !== path) {
      await loadNotes();
      toast(`Moved to ${folder ? folder.split('/').pop() : 'Notes'}`, {
        action: 'Undo',
        onAction: async () => {
          if (await moveNoteTo(moved, folderOf(path))) loadNotes();
        },
      });
    }
  });
}

function wireGrid() {
  $('draft-links').addEventListener('click', (e) => {
    const button = e.target.closest('[data-draft-route]');
    if (button) openFromApp(button.dataset.draftRoute);
  });
  const open = (e) => {
    const card = e.target.closest('.note-card');
    if (!card || e.target.closest('.card-acts')) return;
    isPdf(card.dataset.path) ? openPdf(card.dataset.path) : openFromApp(noteHash(card.dataset.path));
  };
  for (const id of ['notes-grid', 'notes-pinned']) {
    $(id).addEventListener('click', open);
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') open(e);
    });
  }
  gridSize.observe($('notes'));
  wireFolders();
  wireCardActions();

  // Keep's "Take a note…": collapsed until focused, saved when it loses focus or on Ctrl/Cmd+Enter.
  const box = $('take-note');
  const title = $('take-title');
  const body = $('take-body');
  const expand = () => box.classList.add('open');
  const reset = () => {
    title.value = body.value = '';
    box.classList.remove('open');
    body.style.height = '';
  };
  const commit = async () => {
    const t = title.value.trim();
    const b = body.value.replace(/\s+$/, '');
    if (!t && !b.trim()) return reset();
    reset();
    const id = newId();
    const { folder } = state;
    // With no title, the first line is the title, as in the editor (unless it's a list or other markup).
    const content = t ? `# ${t}\n\n${b}${b ? '\n' : ''}` : /^[^\s#\-*+>|`!\[%=<~_\d]/u.test(b) ? `# ${b.replace(/\n+/, '\n\n')}\n` : `${b}\n`;
    try {
      await api.createNote({ folder, client_id: id, title: t ? cut(t, 200) : cut(b.split('\n')[0].replace(/^[-*+]\s+(\[.\]\s+)?/, ''), 60), content });
      await loadNotes();
    } catch (err) {
      const signedOut = err instanceof Unauthorized;
      if (draftOwner != null && (signedOut || unreachable(err))) {
        try {
          queue(draftOwner, id, { kind: 'note', folder, text: content });
          toast('Kept here, and added once the server can be reached');
          if (!signedOut) return;
        } catch {}
      }
      if (signedOut) throw err;
      toast(`Couldn't save: ${err.message}`);
      title.value = t;
      body.value = b;
      expand();
    }
  };
  body.addEventListener('focus', expand);
  title.addEventListener('focus', expand);
  body.addEventListener('input', () => {
    body.style.height = 'auto';
    body.style.height = `${body.scrollHeight}px`;
  });
  box.addEventListener('focusout', () => setTimeout(() => !box.contains(document.activeElement) && commit(), 0));
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) commit();
    if (e.key === 'Escape') document.activeElement.blur();
  });
  $('take-close').addEventListener('click', () => document.activeElement.blur());
  $('take-list').addEventListener('click', () => {
    expand();
    if (!body.value.trim()) body.value = '- [ ] ';
    body.focus();
  });
  $('take-board').addEventListener('click', () => newBoard());
  $('take-open').addEventListener('click', () => {
    const t = title.value.trim();
    const b = body.value;
    reset();
    // Through the address like New, so Back and Escape close it.
    draftText = t ? `# ${t}\n\n${b}` : b;
    newNote();
  });
}

// ---------- card actions (Keep, Split and Tabs layouts) ----------

const noteOf = (path) => state.notes.find((n) => n.path === path);
const desk = () => $('app').classList.contains('desk');

/** Pin or colour a card's note. The open note goes through setMeta, so its editor keeps the new hash. */
async function cardMeta(path, changes) {
  if (screen.path === path) return setMeta(changes);
  await changeMeta(path, changes);
}

async function archiveCard(path) {
  if (screen.path === path) return $('note-archive').click();
  const archived = /^archive\//i.test(path);
  const moved = await moveNoteTo(path, archived ? '' : 'Archive');
  if (!moved) return;
  await loadNotes();
  toast(archived ? 'Unarchived' : 'Archived', {
    action: 'Undo',
    onAction: async () => {
      await moveNoteTo(moved, folderOf(path));
      await loadNotes();
    },
  });
}

/** A copy beside the note (`Name copy.md`), from the card menu: stays on the grid, with the copy one tap away. */
async function copyCard(path) {
  if (screen.path === path) return $('note-duplicate').click();
  try {
    const copy = await api.duplicateNote(path);
    await loadNotes();
    toast('Copy made', { action: 'Open', onAction: () => openFromApp(noteHash(copy.path)) });
  } catch (err) {
    toast(err.message);
  }
}

async function moveCard(path) {
  if (screen.path === path) return $('note-move').click();
  const dest = await pickFolder({
    title: `Move “${fileName(path)}” to…`,
    folders: state.folders.filter(shownFolder),
    current: folderOf(path),
    createFolder: (p) => api.createFolder(p),
  });
  if (dest === null || dest === folderOf(path)) return;
  if (!(await moveNoteTo(path, dest))) return;
  await loadNotes();
  toast(`Moved to ${dest ? dest.split('/').pop() : 'Notes'}`);
}

async function trashCard(path) {
  if (screen.path === path) return $('note-delete').click();
  try {
    // Unsent edits go to the trash with it, so putting it back has them.
    await sendDraft(draftOwner, path).catch(() => {});
    const left = rawUnsaved(path);
    const { trashed_to } = await api.trashNote(path);
    recentRevisions.delete(path);
    clearUnsaved(path);
    toast('Moved to trash', { action: 'Undo', onAction: () => restore(trashed_to, left) });
    loadNotes();
  } catch (err) {
    toast(err.message);
  }
}

/** The right-click menu (and the hover toolbar's ⋯ and palette). `colours` alone shows just the swatches. */
function openCardMenu(path, x, y, { colours = false } = {}) {
  const n = noteOf(path) ?? fileOf(path);
  if (!n) return;
  const pinned = pendingLook(path)?.pinned ?? n.pinned;
  const menu = $('card-menu');
  const item = (act, icon, label, cls = '') => `<button class="new-item${cls}" role="menuitem" data-card-act="${act}">${ic(icon)}<span>${label}</span></button>`;
  if (isPdf(path)) colours = false;
  const swatches = `<div class="card-menu-colors">${['', ...COLORS]
    .map((c) => `<button class="note-swatch${c ? ` c-${c}` : ' none'}${(n.color ?? '') === c ? ' on' : ''}" data-card-color="${c}" aria-label="${c || 'No colour'}" title="${c || 'No colour'}">${c ? '' : ic('format_color_reset')}</button>`)
    .join('')}</div>`;
  const archived = /^archive\//i.test(path);
  menu.innerHTML = colours
    ? swatches
    : isPdf(path)
    ? item('open', 'open_in_new', 'Open') +
      item('download', 'download', 'Download') +
      '<hr class="menu-divider" />' +
      item('move', 'drive_file_move', 'Move to folder…') +
      '<hr class="menu-divider" />' +
      item('trash', 'delete', 'Move to trash', ' danger')
    : item('open', 'open_in_new', 'Open') +
      item('window', 'tab', 'Open in new window') +
      '<hr class="menu-divider" />' +
      item('pin', 'push_pin', pinned ? 'Unpin' : 'Pin') +
      `<div class="new-item card-menu-label">${ic('palette')}<span>Colour</span></div>` +
      swatches +
      item('move', 'drive_file_move', 'Move to folder…') +
      item('copy', 'content_copy', 'Make a copy') +
      item('archive', archived ? 'unarchive' : 'archive', archived ? 'Unarchive' : 'Archive') +
      item('link', 'link', 'Copy link') +
      '<hr class="menu-divider" />' +
      item('trash', 'delete', 'Move to trash', ' danger');
  menu.dataset.path = path;
  menu.hidden = false;
  // Kept on screen: flipped left or up when it would run off the edge.
  const { width, height } = menu.getBoundingClientRect();
  Object.assign(menu.style, {
    left: `${Math.max(8, x + width > innerWidth - 8 ? x - width : x)}px`,
    top: `${Math.max(8, y + height > innerHeight - 8 ? y - height : y)}px`,
    right: 'auto',
  });
  menu.querySelector('button')?.focus();
}

const closeCardMenu = () => ($('card-menu').hidden = true);

async function runCardAct(act, path, from) {
  const n = noteOf(path) ?? fileOf(path);
  if (!n) return;
  const r = from?.getBoundingClientRect();
  if (act === 'more') return openCardMenu(path, r.left, r.bottom + 4);
  if (act === 'colour') return openCardMenu(path, r.left, r.bottom + 4, { colours: true });
  closeCardMenu();
  if (isPdf(path)) {
    if (act === 'open') openPdf(path);
    if (act === 'download') Object.assign(document.createElement('a'), { href: api.fileUrl(path), download: path.split('/').pop() }).click();
    if (act === 'move') moveCard(path);
    if (act === 'trash') trashCard(path);
    return;
  }
  if (act === 'open') openFromApp(noteHash(path));
  if (act === 'window') window.open(noteHash(path), '_blank', 'noopener');
  if (act === 'pin') {
    if (screen.path === path) toggleOpenPin();
    else changeMeta(path, {}, true);
  }
  if (act === 'move') moveCard(path);
  if (act === 'copy') copyCard(path);
  if (act === 'archive') archiveCard(path);
  if (act === 'trash') trashCard(path);
  if (act === 'link') {
    await copyText(`${location.origin}/${noteHash(path)}`)
      .then(() => toast('Link copied'))
      .catch(() => toast("Couldn't copy the link"));
  }
}

function wireCardActions() {
  // One toolbar, moved into whichever card the pointer is over.
  const acts = document.createElement('div');
  acts.className = 'card-acts';
  acts.innerHTML = [
    ['pin', 'push_pin', 'Pin'],
    ['colour', 'palette', 'Colour'],
    ['archive', 'archive', 'Archive'],
    ['more', 'more_horiz', 'More'],
  ]
    .map(([act, icon, label]) => `<button type="button" data-card-act="${act}" aria-label="${label}" title="${label}">${ic(icon)}</button>`)
    .join('');
  document.addEventListener('mouseover', (e) => {
    const card = e.target.closest?.('#notes .note-card');
    if (!card || !desk() || acts.parentNode === card) return;
    if (isPdf(card.dataset.path)) return acts.remove();
    const n = noteOf(card.dataset.path);
    const pinned = pendingLook(card.dataset.path)?.pinned ?? n?.pinned;
    const pin = acts.querySelector('[data-card-act="pin"]');
    pin.querySelector('m3e-icon').toggleAttribute('filled', !!pinned);
    pin.title = pinned ? 'Unpin' : 'Pin';
    pin.setAttribute('aria-label', pin.title);
    card.append(acts);
  });
  acts.addEventListener('click', (e) => {
    e.stopPropagation();
    const b = e.target.closest('[data-card-act]');
    if (b) runCardAct(b.dataset.cardAct, b.closest('.note-card').dataset.path, b);
  });
  document.addEventListener('contextmenu', (e) => {
    const card = e.target.closest?.('#notes .note-card');
    if (!card || !desk()) return;
    e.preventDefault();
    openCardMenu(card.dataset.path, e.clientX, e.clientY);
  });
  const menu = $('card-menu');
  menu.addEventListener('click', (e) => {
    const colour = e.target.closest('[data-card-color]');
    if (colour) {
      closeCardMenu();
      return cardMeta(menu.dataset.path, { color: colour.dataset.cardColor || null });
    }
    const b = e.target.closest('[data-card-act]');
    if (b) runCardAct(b.dataset.cardAct, menu.dataset.path, b);
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closeCardMenu();
  });
  document.addEventListener('mousedown', (e) => !menu.hidden && !e.target.closest('#card-menu') && closeCardMenu());
  addEventListener('blur', closeCardMenu);
}

// ---------- fullscreen note ----------

const liveExtension = new Compartment();
const screen = {
  path: null, // null while a new note is still a draft
  draftId: null,
  folder: '',
  hash: null,
  saved: '', // text as last saved / loaded
  editor: null,
  timer: null,
  saving: null,
  poll: null,
  color: null,
  pinned: false,
  private: false,
  failures: 0,
  live: null, // the live co-editing session (live.js), while the note is open on the server for it
  deletedGuid: null,
  retainedDraft: null, // the stash of a conflict copy that failed on opening, kept while live saves clear the rest
  conflictId: null, // the conflict copy being made, until it's known to be
  stashed: null, // the draft kept for this note, as this editor last wrote or restored it
  restoredLiveDraft: undefined, // after a restore, only clear drafts this session wrote
};

// Keep a few saved revisions in this tab for Back → reopen, not in the service worker's shared shell cache.
function rememberRevision(mtime = Date.now()) {
  const { path, hash, saved: content, pinned, private: isPrivate, color } = screen;
  cacheRevision({ path, hash, content, pinned, private: isPrivate, color, mtime });
}

function cacheRevision({ path, hash, content, pinned, private: isPrivate, color, mtime }) {
  recentRevisions.delete(path);
  recentRevisions.set(path, { path, hash, content, pinned, private: isPrivate, color, mtime });
  if (recentRevisions.size > 20) recentRevisions.delete(recentRevisions.keys().next().value);
}

function repathRevision(from, to) {
  const revision = recentRevisions.get(from);
  if (!revision || from === to) return;
  recentRevisions.delete(from);
  recentRevisions.set(to, { ...revision, path: to });
}

/** The live session, once it's started and unless the server turned it down: then the server saves, not us. */
const live = () => (screen.live?.started && !screen.live.unavailable ? screen.live : null);
const dirty = () => {
  const session = live();
  if (session) return session.pending();
  return screen.editor && screen.editor.getText() !== screen.saved;
};
let loadingText = deferredEditorText();

function setStatus(text, kind = '') {
  const el = $('note-status');
  el.textContent = text;
  el.dataset.kind = kind;
}

function linkTargets() {
  return state.notes.filter((n) => !/\.excalidraw\.md$/i.test(n.path)).map((n) => ({ label: fileName(n.path), detail: folderOf(n.path) }));
}

// A name written on a Mac can have its accents as separate characters.
const nameKey = (name) => name.toLowerCase().normalize();

/** The note a [[link]] means, as Obsidian finds it: by path, then file name, then title. */
function findLinked(target) {
  const lower = nameKey(target.split('#')[0].replace(/\.md$/i, '').trim());
  const name = lower.split('/').pop();
  return (
    state.notes.find((n) => nameKey(n.path) === `${lower}.md`) ??
    state.notes.find((n) => nameKey(fileName(n.path)) === name) ??
    // A board's link has its `.excalidraw`.
    state.notes.find((n) => nameKey(n.path.split('/').pop()) === `${name}.md`) ??
    state.notes.find((n) => nameKey(n.title) === lower)
  );
}

async function openLink(target, { external, path } = {}) {
  if (external) return window.open(target, '_blank', 'noopener');
  const name = target.split('#')[0].replace(/\.md$/i, '').trim();
  // [[#Heading]]: further up or down this note.
  if (!name) {
    const heading = target.split('#').pop().trim().toLowerCase();
    const line = screen.editor.getText().split('\n').findIndex((l) => /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(l)?.[1].toLowerCase() === heading);
    if (line >= 0) screen.editor.goToLine(line);
    return;
  }
  if (isPdf(name)) return viewPdf({ title: name.split('/').pop(), url: api.attachmentUrl(name), name: name.split('/').pop() });
  // Before the list is in, every link looks like one to a note that doesn't exist yet.
  if (!state.loaded) await loadNotes();
  if (!state.loaded) return;
  const hit = state.notes.find((n) => n.path === path) ?? findLinked(target);
  await flush();
  if (hit) return navigate(noteHash(hit.path));
  // Like Obsidian: following a link to a note that doesn't exist creates it.
  try {
    const created = await api.createNote({ title: name.split('/').pop(), folder: name.includes('/') ? folderOf(name) : '', content: `# ${name.split('/').pop()}\n\n` });
    await loadNotes();
    navigate(noteHash(created.path));
  } catch (err) {
    toast(err.message);
  }
}

const isBoardPath = (path) => /\.excalidraw\.md$/i.test(path ?? '');

function isDark() {
  const scheme = document.getElementById('theme')?.getAttribute('scheme');
  return scheme === 'dark' || (scheme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
}

/** Excalidraw and React download only when a board opens. */
async function mountBoard(text) {
  screen.live?.destroy();
  screen.live = null;
  screen.editor?.destroy();
  screen.editor = null;
  const initial = deferredEditorText();
  initial.replace(null, text);
  loadingText = initial;
  $('note-editor').innerHTML = '';
  $('note-screen').classList.add('board');
  window.EXCALIDRAW_ASSET_PATH = '/excalidraw/';
  const { createBoard } = await import('./board.js');
  screen.editor = createBoard({
    parent: $('note-editor'),
    text: initial.take(text),
    dark: isDark(),
    attachmentUrl: (name) => api.attachmentUrl(name),
    upload: (file) => api.attach(file),
    onError: (err) => toast(`Image upload failed: ${err.message}`),
    onChange: () => {
      setStatus('Editing…');
      clearTimeout(screen.timer);
      screen.timer = setTimeout(save, SAVE_DELAY * 2);
    },
  });
}

/** New board in Boards/, named by the time like the Excalidraw plugin does. */
export async function newBoard() {
  try {
    const { emptyBoard } = await import('./board.js');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
    const created = await api.createNote({ folder: 'Boards', title: `Drawing ${stamp}.excalidraw`, content: emptyBoard() });
    openFromApp(noteHash(created.path));
  } catch (err) {
    toast(`Couldn't make a board: ${err.message}`);
  }
}

const liveUrl = (path) => `/api/live?path=${encodeURIComponent(path)}${draftOwner == null ? '' : `&subject=${encodeURIComponent(draftOwner)}`}`;

/**
 * Live co-editing for the open note: everyone with it open (here, in other tabs and devices, on its share link) types
 * into the same copy and sees each other's cursors. The server saves; a new note joins once its first save makes a file.
 */
function startLive({ expectedGuid, restored, resume } = {}) {
  screen.restoredLiveDraft = expectedGuid ? null : undefined;
  const stash = screen.path && readUnsaved(screen.path);
  // A failed conflict copy belongs to another version, not to the editor joining this session: it stays for the next
  // open to retry, until typing here stashes over it.
  screen.retainedDraft = stash && stash.base !== screen.hash ? rawUnsaved(screen.path) : null;
  const session = liveSession({
    start: !!screen.path,
    base: { text: screen.saved, hash: screen.hash },
    expectedGuid,
    resume,
    url: () => liveUrl(screen.path),
    // The draft kept offline has these edits under identities of its own: sent later as well, they'd be in twice.
    onCommit: () => {
      if (screen.live === session) stashUnsaved();
    },
    onStatus: (text, kind) => {
      if (screen.live === session && (!expectedGuid || session.bound)) setStatus(text, kind);
    },
    onPeople: (people) => {
      if (screen.live === session) renderPeople($('note-people'), people);
    },
    onSaved: (hash) => {
      if (screen.live !== session) return;
      screen.deletedGuid = null;
      syncLookFromText(screen.editor.getText());
      // Until ours are in, the hash stays the one the saved text goes with: a draft kept now is based on that.
      if (session.bound && !session.pending()) {
        const mtime = hash === screen.hash ? recentRevisions.get(screen.path)?.mtime : undefined;
        screen.hash = hash;
        screen.saved = screen.editor.getText();
        rememberRevision(mtime);
        clearLiveDraft();
        if (restored?.hash === hash) {
          Object.assign(screen, { pinned: restored.pinned, private: restored.private, color: restored.color });
          restored = null;
          applyLook();
        }
      }
    },
    onGone: () => {
      if (screen.live !== session) return;
      // Keep the last saved text as the baseline so an untouched editor can pick up a restore.
      // Actual edits still use the regular conflict-copy fallback if the note stays gone.
      screen.live = null;
      screen.deletedGuid = session.guid ?? expectedGuid ?? null;
      recentRevisions.delete(screen.path);
      renderPeople($('note-people'), []);
      setStatus('Deleted elsewhere', 'error');
      // If this was a rejected restore probe, wait for the next change or poll before trying again.
      if (session.guid && dirty()) api.note(screen.path).catch(followMoved(screen.path));
      else if (session.guid) refreshOpenNote();
    },
    onMoved: (path) => {
      if (screen.live === session && screen.path !== path) follow(screen.path, path);
    },
    onUnavailable: () => {
      if (screen.live !== session) return;
      renderPeople($('note-people'), []);
      if (dirty()) return save();
      // The failed try left "Reconnecting…" up.
      const { mtime } = recentRevisions.get(screen.path) ?? {};
      setStatus(mtime ? `Edited ${relative(mtime)}` : 'Saved');
    },
  });
  return session;
}

/** `resume`: the tab's editing state from last time. `liveDoc`: the live document an offline draft was typed into. */
function mountEditor(text, resume, liveDoc) {
  loadingText = deferredEditorText();
  screen.live?.destroy();
  screen.editor?.destroy({ path: screen.path, folder: screen.folder });
  $('note-editor').innerHTML = '';
  $('note-screen').classList.remove('board');
  screen.live = startLive({ resume: liveDoc });
  screen.frontmatter = frontmatterOf(text);
  renderPeople($('note-people'), []);
  screen.editor = createEditor({
    parent: $('note-editor'),
    doc: text,
    resume,
    // Opened from a search: its words are lit up in the note.
    highlight: searchTerms(state.q),
    extensions: [liveExtension.of(screen.live.extension)],
    onChange: () => {
      showFileName();
      syncLookFromText(screen.editor.getText());
      document.dispatchEvent(new CustomEvent('sink:edit'));
      if (live()) {
        // The server saves. Offline, the text is kept here too, in case the tab closes before it's back.
        if (!screen.live.connected || !screen.live.bound) stashUnsaved();
        return;
      }
      setStatus('Editing…');
      clearTimeout(screen.timer);
      screen.timer = setTimeout(save, SAVE_DELAY);
      if (screen.path) stashUnsaved();
      else stashNewDraft();
    },
    onOpenLink: openLink,
    resolveEmbed: (name) => api.attachmentUrl(name),
    resolveImage: (src) => (/^(https?:|data:|\/)/i.test(src) ? src : api.attachmentUrl(decodeLink(src).replace(/^(\.\.\/)+/, ''))),
    loadEmbed: async (target) => {
      // A note opened straight from the address bar can be up before the list it's looked up in.
      if (!state.loaded) await listing?.catch(() => {});
      const hit = findLinked(target);
      return hit ? api.note(hit.path) : null;
    },
    path: screen.path,
    linkTargets,
    uploadFile: async (file) => {
      setStatus('Uploading…');
      const { embed } = await api.attach(file);
      return embed;
    },
    onLateEmbed: addLateEmbed,
    onError: (err) => toast(`Upload failed: ${err.message}`),
    // /template: a filled-in template at the cursor.
    pickTemplate: () => chooseTemplate(screen.path ? fileName(screen.path) : '', { inline: true }),
  });
}

/** Puts an image that was still uploading when its note was left into the note: where it was pasted, or at the end if the text changed since. */
async function addLateEmbed(note, embed, before, after) {
  if (!note.path) {
    // Nothing else had been written, or it's a draft this tab still holds and will send itself.
    const content = blank(before) ? after : `${embed}\n`;
    note.path = (await api.createNote({ folder: note.folder, title: draftTitle(content), content })).path;
    return;
  }
  const { content, hash } = await api.note(note.path);
  const now = normalizeLineEndings(content);
  await api.saveNote(note.path, now === before ? after : `${now.trimEnd()}\n\n${embed}\n`, hash);
}

// Keep a new note in this tab until there is a server path for it.
function stashNewDraft() {
  if (!draftOwner) return false;
  try {
    const text = screen.editor.getText();
    if (blank(text)) clearNewDraft();
    else sessionStorage.setItem(newDraftKey(screen.draftId), JSON.stringify({ folder: screen.folder, text }));
    return true;
  } catch {
    return false;
  }
}

function readNewDraft(id) {
  if (!draftOwner) return null;
  try {
    const draft = JSON.parse(sessionStorage.getItem(newDraftKey(id)));
    if (typeof draft?.folder === 'string' && typeof draft.text === 'string') return draft;
  } catch {}
  return null;
}

/** This tab keeps new drafts too, but only while it's open. */
function queueNewDraft() {
  if (draftOwner == null) return;
  try {
    queue(draftOwner, screen.draftId, { kind: 'note', folder: screen.folder, text: screen.editor.getText() });
  } catch {}
}

function clearNewDraft() {
  if (!draftOwner) return;
  unqueue(draftOwner, screen.draftId);
  try {
    sessionStorage.removeItem(newDraftKey(screen.draftId));
  } catch {}
}

// An open note's edits reach the server from its editor. The lock keeps every tab's outbox away from its draft
// meanwhile: sent over REST too, the text would land in the live document twice.
let held = null;
const noteLock = (path) => `sink:note:${JSON.stringify([draftOwner, path])}`;
function holdNote(path) {
  const name = path && draftOwner != null && navigator.locks ? noteLock(path) : null;
  if (held?.name === name) return held?.ready;
  held?.release();
  held = null;
  if (!name) return;
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const ready = new Promise((resolve) => navigator.locks.request(name, { mode: 'shared' }, () => (resolve(), released)).catch(resolve));
  held = { name, ready, release };
  return held.ready;
}

// Held while this tab is open, so the others can tell whether a draft's editor is still there to send it.
const tabId = newId();
const tabLock = (id) => `sink:tab:${id}`;
navigator.locks?.request(tabLock(tabId), () => new Promise(() => {})).catch(() => {});

/** A draft whose tab is still there with the note open, to send it itself. */
const inAnotherTab = async (draft) =>
  !!draft.tab && draft.tab !== tabId && !draft.closed && (await navigator.locks.query()).held.some(({ name }) => name === tabLock(draft.tab));

/**
 * Whether this tab may put a draft into an editor: not while the tab that typed it is still at it, nor once another
 * tab has restored it, or its text would land in the note twice.
 */
const taken = new Set();
async function takeDraft(path, draft) {
  if (!draft || !navigator.locks) return true;
  if (await inAnotherTab(draft)) return false;
  const name = `sink:draft:${JSON.stringify([draftOwner, path, draft.at])}`;
  if (taken.has(name)) return true;
  return new Promise((resolve) => {
    navigator.locks.request(name, { ifAvailable: true }, (lock) => {
      resolve(!!lock);
      if (!lock) return;
      taken.add(name);
      return new Promise(() => {});
    });
  });
}

/**
 * Keeps unsaved text in the browser, so a crash or a dead NAS doesn't lose it. `closing`: no editor will hold it after
 * this. There's one draft per note, so when tabs have different unsent edits, one that's closing or closed is kept as
 * a conflict copy instead of being written over.
 */
function stashUnsaved(closing = false) {
  holdNote(screen.path);
  if (!dirty()) return live() ? clearLiveDraft() : clearSaved();
  let { hash: base } = screen;
  let text = screen.editor.getText();
  const revision = recentRevisions.get(screen.path);
  // A metadata save can reach the cache before the first live sync. Carry it into a body-only draft,
  // but don't relabel a draft whose original body changed on the server or whose frontmatter was edited locally.
  if (live()?.bound === false && revision && revision.hash !== base &&
      bodyOf(revision.content) === bodyOf(screen.saved) && frontmatterOf(text) === frontmatterOf(screen.saved)) {
    base = revision.hash;
    text = frontmatterOf(revision.content) + bodyOf(text);
  }
  try {
    const raw = rawUnsaved(screen.path);
    const other = raw === screen.stashed ? null : parseUnsaved(raw);
    if (other && other.text !== text && other.text !== screen.saved && draftOwner != null && (closing || other.closed)) {
      queue(draftOwner, newId(), { kind: 'note', folder: screen.folder, title: conflictTitle(screen.path), text: other.closed ? other.text : text });
      if (!other.closed) return;
    }
    const draft = { base, text, sent: live()?.sent, at: Date.now(), tab: tabId, closed: closing || undefined, conflict: screen.conflictId ?? undefined };
    const doc = closing ? live()?.snapshot() : live()?.draft();
    const keep = (value) => {
      const raw = JSON.stringify(value);
      localStorage.setItem(draftKey(screen.path), raw);
      screen.stashed = raw;
    };
    try {
      keep({ ...draft, live: doc && doc.state.length <= MAX_DRAFT_DOC ? packDoc(doc) : undefined });
    } catch {
      keep(draft);
    }
    if (live() && screen.restoredLiveDraft !== undefined) screen.restoredLiveDraft = screen.stashed;
  } catch {}
}

// A draft made in a live document keeps that document too: sent back into the server's, what the server got before the
// connection went isn't added again. Without it (too big, or no room) the text is still there to save.
const MAX_DRAFT_DOC = 200_000;
const packDoc = ({ guid, state }) => ({ guid, update: btoa(Array.from(state, (b) => String.fromCharCode(b)).join('')) });
const unpackDoc = ({ guid, update }) => ({ guid, state: Uint8Array.from(atob(update), (c) => c.charCodeAt(0)) });

function clearUnsaved(path, owner = draftOwner) {
  try {
    const hadDraft = rawUnsaved(path, owner) != null;
    localStorage.removeItem(draftKey(path, owner));
    if (hadDraft && owner != null && owner === draftOwner && pendingMeta(owner).has(path)) retryPendingMeta();
  } catch {}
}
/** The open note is saved, so its draft can go, unless it's what another tab, or one closed since, has still to send. */
function clearSaved() {
  const raw = rawUnsaved(screen.path);
  const { closed, tab = tabId } = parseUnsaved(raw) ?? {};
  if (raw === screen.stashed || (!closed && tab === tabId)) clearUnsaved(screen.path);
}
function moveUnsaved(from, to) {
  let raw = rawUnsaved(from);
  if (raw == null || from === to) return;
  try {
    // One there already, of an earlier note there or typed since the move: the older is kept as a note of its own.
    const [ours, theirs] = [parseUnsaved(raw), readUnsaved(to)];
    if (ours && theirs && ours.text !== theirs.text) {
      const older = ours.at > theirs.at ? theirs : ours;
      if (draftOwner == null) return;
      queue(draftOwner, newId(), { kind: 'note', folder: folderOf(to), title: conflictTitle(to), text: older.text });
      if (older === ours) raw = null;
    }
    if (raw) localStorage.setItem(draftKey(to), raw);
    clearUnsaved(from);
  } catch {}
}

function parseUnsaved(raw) {
  try {
    const draft = JSON.parse(raw);
    return typeof draft?.text === 'string' ? draft : null;
  } catch {
    return null;
  }
}
function readUnsaved(path) {
  return parseUnsaved(rawUnsaved(path));
}
function rawUnsaved(path, owner = draftOwner) {
  try {
    return localStorage.getItem(draftKey(path, owner));
  } catch {
    return null;
  }
}
/** One kept by a version that didn't say whose it was: offered, as it can be another account's. */
function offerLegacyDraft(note) {
  if (draftOwner == null || rawUnsaved(note.path) != null) return;
  const raw = rawUnsaved(note.path, null);
  const draft = parseUnsaved(raw);
  if (!draft) return;
  const drop = () => {
    if (rawUnsaved(note.path, null) === raw) clearUnsaved(note.path, null);
  };
  if (normalizeLineEndings(draft.text) === note.content) return drop();
  const offer = (action, onAction) => toast('This browser has unsaved text for this note from before an update.', { action, duration: 20_000, onAction });
  if (draft.base === note.hash) {
    offer('Restore', () => {
      if (screen.path !== note.path || !screen.editor || dirty()) return;
      screen.editor.setText(draft.text);
      drop();
    });
  } else {
    // The note has changed since.
    offer('Save as a copy', async () => {
      try {
        const copy = await createOnce({ folder: folderOf(note.path), title: conflictTitle(note.path), content: draft.text, client_id: `conflict-${draft.at ?? draft.base}` });
        drop();
        toast(`Saved as “${fileName(copy.path)}”.`, { duration: 8000 });
        loadNotes();
      } catch {
        toast('Couldn’t save the copy. The text is still in this browser.');
      }
    });
  }
}
function clearLiveDraft() {
  if (screen.restoredLiveDraft !== undefined) {
    if (screen.restoredLiveDraft && rawUnsaved(screen.path) === screen.restoredLiveDraft) clearUnsaved(screen.path);
    return;
  }
  if (!screen.retainedDraft || rawUnsaved(screen.path) !== screen.retainedDraft) clearSaved();
}

/** Notes with unsaved edits in this browser, except the one open here (its editor is seeing to them). */
export const unsavedDrafts = () =>
  ownEntries(localStorage, draftPrefix, draftOwner)
    .filter(([path, draft]) => typeof draft?.text === 'string' && !(screen.editor && path === screen.path))
    .map(([path, draft]) => ({ path, at: draft.at }));
export const outbox = () => waiting(draftOwner);
export const discardWaiting = (id) => unqueue(draftOwner, id);

let replaying = null;
let replayTimer;
/** Sends what's waiting: todos, new notes, and edits to notes that aren't open anywhere. */
export function replayOutbox() {
  replaying ??= sendWaiting()
    .catch(() => {})
    .finally(() => {
      replaying = null;
      clearTimeout(replayTimer);
      replayTimer = null;
      document.dispatchEvent(new CustomEvent('sink:outbox'));
    });
  return replaying;
}

function replayLater() {
  if (!replaying && !replayTimer && (outbox().length || unsavedDrafts().length)) replayTimer = setTimeout(replayOutbox, 2 * POLL_MS);
}

async function sendWaiting() {
  const owner = draftOwner;
  if (!outbox().length && !unsavedDrafts().length) return;
  // Another tab may have signed in as someone else since: this is theirs to never see.
  if ((await api.me()).subject !== owner) return;
  let sent = 0;
  // One the server won't take, or can't just now, doesn't hold up the rest.
  const attempt = async (send) => {
    if (owner !== draftOwner) return;
    try {
      if (await send()) sent++;
    } catch (err) {
      if (err instanceof Unauthorized || err instanceof TypeError) throw err;
    }
  };
  try {
    for (const item of outbox()) await attempt(() => (item.kind === 'todo' ? sendTodo(owner, item) : sendNewNote(owner, item)));
    for (const { path } of unsavedDrafts()) await attempt(() => sendDraft(owner, path));
  } finally {
    if (sent) {
      loadNotes().catch(() => {});
      loadTodoBadge();
      if (!$('todos').hidden) loadTodos();
    }
  }
}

async function sendTodo(owner, item) {
  await api.addTodo(item.body);
  unqueue(owner, item.id, item);
  return true;
}

async function sendNewNote(owner, { id }) {
  // Open here, or about to be: the editor saves it. So does another tab's, which holds its lock.
  if ((screen.editor && !screen.path && screen.draftId === id) || location.hash.includes(id)) return false;
  if (!navigator.locks) return postNewNote(owner, id);
  return navigator.locks.request(noteLock(id), { ifAvailable: true }, (lock) => !!lock && postNewNote(owner, id));
}

/** Makes a note once however often it's sent, with the text as it is now. */
async function createOnce(note, init) {
  const made = await api.createNote(note, init);
  // An earlier try had got through: `content` is what it saved.
  if (made.content == null || normalizeLineEndings(made.content) === normalizeLineEndings(note.content)) return made;
  return { ...made, ...(await api.saveNote(made.path, note.content, made.hash, init)) };
}

async function postNewNote(owner, id) {
  const item = waiting(owner).find((it) => it.id === id);
  if (!item) return false;
  await createOnce({ folder: item.folder, title: item.title ?? draftTitle(item.text), content: item.text, client_id: item.id });
  unqueue(owner, item.id, item);
  if (readNewDraft(item.id)?.text === item.text) sessionStorage.removeItem(newDraftKey(item.id));
  return true;
}

/** Without locks (plain http) there's no telling whether a tab has the note open: its draft waits for the next open. */
async function sendDraft(owner, path) {
  let movedTo;
  const sent = await navigator.locks?.request(noteLock(path), { ifAvailable: true }, async (lock) => {
    const raw = rawUnsaved(path, owner);
    const draft = parseUnsaved(raw);
    // A rename moves the draft before the editor's tab has the lock for the new name.
    if (!lock || !draft || (screen.editor && screen.path === path) || (await inAnotherTab(draft))) return false;
    // The note can't open until this is done, so it doesn't wait long.
    const init = { signal: AbortSignal.timeout(15_000) };
    try {
      await api.saveNote(path, draft.text, draft.base, init, { live: draft.live });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err;
      const current = err.body?.current;
      // Where it went, if the server knows.
      movedTo = !current && err.body?.moved_to;
      if (movedTo) return false;
      // Not there: maybe renamed, which the change stream says once it's back (or just did, and the draft has moved).
      if (!current && (missingChanges || rawUnsaved(path, owner) !== raw)) return false;
      const now = current && normalizeLineEndings(current.content);
      if (now === normalizeLineEndings(draft.text) || (current && draft.live && (await sendDraftDoc(liveUrl(path), unpackDoc(draft.live))))) {
        // Already there, or in now: the server had only some of it.
      }
      // What this tab had sent before its connection dropped, and nothing else: no conflict.
      else if (current && now === draft.sent) await api.saveNote(path, draft.text, current.hash, init, { live: draft.live });
      else {
        const copy = await createOnce({ folder: folderOf(path), title: conflictTitle(path), content: draft.text, client_id: draft.conflict ?? `conflict-${draft.at}` }, init);
        toast(`${fileName(path)} changed somewhere else. Your unsaved version was saved as “${fileName(copy.path)}”.`, { duration: 8000 });
      }
    }
    if (rawUnsaved(path, owner) === raw) clearUnsaved(path, owner);
    return true;
  });
  if (!movedTo || owner !== draftOwner) return sent;
  moveUnsaved(path, movedTo);
  return sendDraft(owner, movedTo);
}

function applyLook() {
  const el = $('note-screen');
  const pinned = pendingLook(screen.path)?.pinned ?? screen.pinned;
  el.className = `note-screen${screen.color ? ` c-${screen.color}` : ''}${isBoardPath(screen.path) ? ' board' : ''}${el.classList.contains('expanded') ? ' expanded' : ''}`;
  $('note-pin').innerHTML = ic('push_pin', '', pinned ? ' filled' : '');
  $('note-pin').setAttribute('aria-label', pinned ? 'Unpin' : 'Pin');
  const archived = /^archive\//i.test(screen.path ?? '');
  $('note-archive').querySelector('m3e-icon').setAttribute('name', archived ? 'unarchive' : 'archive');
  $('note-archive').querySelector('span').textContent = archived ? 'Unarchive' : 'Archive';
  $('note-private').querySelector('m3e-icon').setAttribute('name', screen.private ? 'lock_open' : 'lock');
  $('note-private').querySelector('span').textContent = screen.private ? 'Show to AI' : 'Hide from AI';
  // Where the note lives (or will), drafts included: the same crumb before and after the first save.
  $('note-crumb').textContent = screen.folder || 'Notes';
  showFileName();
  for (const b of $('note-colors').querySelectorAll('[data-color]')) b.classList.toggle('on', (b.dataset.color || null) === screen.color);
  announce();
}

/** Tells the layout (tabs, details panel) and the grid which note is open now, or that none is. */
function announce() {
  for (const c of document.querySelectorAll('.note-card')) c.classList.toggle('open', c.dataset.path === screen.path);
  document.dispatchEvent(new CustomEvent('sink:note'));
}

/** The open note, for the layout's tabs and details panel. `open` is false once it's closed; a draft has no path. */
export const openNoteInfo = () => ({
  open: !!screen.editor && !$('note-screen').hidden,
  path: screen.path,
  folder: screen.folder,
  color: screen.color,
  pinned: pendingLook(screen.path)?.pinned ?? screen.pinned,
  board: isBoardPath(screen.path),
  text: screen.editor?.getText() ?? '',
});
export const allNotes = () => state.notes;
export const notesLoaded = () => state.loaded;
const CONFLICT = / \(conflict [^)]+\)( \d+)?(?=(\.excalidraw)?\.md$)/i;
/** Copies kept when a note had changed elsewhere, each with the note it was a version of (null if that's gone). */
export const conflictNotes = () =>
  state.notes
    .filter((n) => CONFLICT.test(n.path))
    .map((n) => {
      const from = n.path.replace(CONFLICT, '').toLowerCase();
      return { ...n, original: state.notes.find((o) => o.path.toLowerCase() === from)?.path ?? null };
    });
export const allFolders = () => state.folders.filter(shownFolder);
export const currentFolder = () => state.folder;
export const setOpenMeta = (changes) => setMeta(changes);
export const toggleOpenPin = () => setMeta({}, true);
export const goToLine = (line) => screen.editor?.goToLine(line);
export const formatNote = (kind) => screen.editor?.format?.(kind);
export const insertImages = (files) => screen.editor?.insertFiles?.(files);
export async function moveOpenNote(folder) {
  await flush();
  if (!screen.path || folder === screen.folder) return;
  const from = screen.path;
  const moved = await moveNoteTo(from, folder);
  if (moved) relocate(from, moved);
  else applyLook();
  loadNotes();
}

/** The open note's file moved. False if it isn't the open one any more: you can leave while the move is on its way. */
function relocate(from, path) {
  // The change stream may have said so first.
  if (screen.path !== from && screen.path !== path) return false;
  Object.assign(screen, { path, folder: folderOf(path) });
  history.replaceState(history.state, '', noteHash(path));
  applyLook();
  return true;
}

/** A note that doesn't start with a heading has no title on the page: show its name above it, as Obsidian does. */
function showFileName() {
  const body = (screen.editor?.getText() ?? '').replace(/^---\n[\s\S]*?\n---(\n|$)/, '').trimStart();
  $('note-filename').hidden = !screen.path || isBoardPath(screen.path) || /^#\s/.test(body);
  $('note-filename').textContent = screen.path ? fileName(screen.path) : '';
}

// Only keep editing state for tabs still on the strip. The server remains
// the source of note text, including changes made while a tab was away.
const tabViews = new Map();
const tabbed = () => $('app').dataset.layout === 'tabs';
export function retainTabViews(paths) {
  for (const path of tabViews.keys()) if (!paths.includes(path)) tabViews.delete(path);
}

function rememberTab() {
  if (!tabbed() || !screen.path || !screen.editor?.snapshot || noteHidden()) return;
  tabViews.set(screen.path, {
    ...screen.editor.snapshot(),
    scroll: document.querySelector('#note-screen .note-scroll').scrollTop,
    details: $('note-info').scrollTop,
  });
}

let openSeq = 0;
// A note is on its way: the desktop layouts keep the page hidden until it has loaded, and leaving meanwhile cancels it.
let opening = false;
// The open note is on its way out, but still up until its last save is through.
let closing = false;
export async function openNote(path, { line } = {}) {
  // Already open, unless another note is on its way in: then this one has to win, so it opens again.
  if (screen.path === path && !$('note-screen').hidden && !opening && !closing) {
    if (line != null) screen.editor.goToLine(line);
    return;
  }
  // A later open (a quick Back, a second click) wins; this one stops at its next await.
  const seq = ++openSeq;
  opening = true;
  closing = false;
  const switching = tabbed() && screen.editor && screen.path !== path;
  let offline = false;
  const draft = rawUnsaved(path);
  // Offline, a note opened lately in this tab still opens, from the copy kept then.
  const read = async () => {
    try {
      return await api.note(path);
    } catch (err) {
      if (err.status === 404) recentRevisions.delete(path);
      if (!(err instanceof TypeError) || !recentRevisions.has(path)) throw err;
      offline = true;
      return recentRevisions.get(path);
    }
  };
  try {
    // Keep the old editor mounted during the read. Swapping the two in one
    // frame avoids a blank page and a flash of Home between open tabs.
    const next = switching || (tabbed() && tabViews.has(path)) ? await read() : null;
    if (seq !== openSeq) return;
    await closeEditor();
    if (seq !== openSeq) return;
    const resume = tabbed() ? tabViews.get(path) : null;
    const grow = noteHidden() && desk() && !resume;
    if (!grow) showScreen();
    if (!next && !resume) setStatus('Opening…');
    let note = next ?? await read();
    if (seq !== openSeq) return;
    await holdNote(note.path);
    // The outbox sent its draft while the lock was awaited: what was read is from before that.
    if (draft && !rawUnsaved(note.path)) note = await read();
    let raw;
    let ours;
    do ours = await takeDraft(note.path, parseUnsaved((raw = rawUnsaved(note.path))));
    while (raw !== rawUnsaved(note.path));
    if (seq !== openSeq) return;
    // The file has changed since, maybe only by some of the draft itself, which the server got before the connection went.
    const left = ours && !offline ? parseUnsaved(raw) : null;
    if (left?.live && left.base !== note.hash && left.sent !== normalizeLineEndings(note.content)) {
      // Sent and not answered (null), the server may have it: it stays to be sent again, which adds nothing twice.
      const merged = await sendDraftDoc(liveUrl(note.path), unpackDoc(left.live), 5000).catch(() => null);
      if (merged) {
        if (rawUnsaved(note.path) === raw) clearUnsaved(note.path);
        note = await read();
      }
      ours = merged === false;
      if (seq !== openSeq) return;
    }
    const content = normalizeLineEndings(note.content);
    Object.assign(screen, { path: note.path, folder: folderOf(note.path), hash: note.hash, saved: content, pinned: note.pinned, private: note.private, color: note.color, fresh: false, conflictId: null, stashed: null });
    offerLegacyDraft({ path: note.path, hash: note.hash, content });
    const liveDraft = recentRevisions.get(note.path)?.liveDraft;
    rememberRevision(note.mtime);
    opened.touch(note.path);
    let text = content;
    let liveDoc;
    // Unsaved edits from last time, made on this exact version: bring them back.
    const stash = ours ? readUnsaved(note.path) : null;
    if (stash) {
      const draftText = normalizeLineEndings(stash.text);
      const matchingSnapshot = liveDraft && liveDraft.stash === rawUnsaved(note.path);
      let matchingBase = stash.base === note.hash || stash.sent === content;
      if (offline && !matchingBase && matchingSnapshot && stash.base === liveDraft.base.hash) {
        // The cache may know a metadata save this live document hasn't seen. Keep the draft's actual
        // base and Yjs identities until it syncs; the cached pin and colour still apply to the editor.
        Object.assign(screen, { hash: liveDraft.base.hash, saved: liveDraft.base.content });
        matchingBase = true;
      }
      if (matchingBase) liveDoc = matchingSnapshot ? liveDraft.snapshot : stash.live && unpackDoc(stash.live);
      if (draftText === content && !liveDoc) {
        if (!offline || matchingBase) clearUnsaved(note.path);
      } else if (matchingBase) {
        text = draftText;
        screen.stashed = rawUnsaved(note.path);
        toast('Restored unsaved changes');
      } else if (!offline) {
        // The note changed elsewhere since: keep them as a sibling note, like a conflict.
        // If that fails too (still offline), the stash stays for next time and the note opens anyway.
        try {
          const copy = await createOnce({ folder: folderOf(note.path), title: conflictTitle(note.path), content: stash.text, client_id: stash.conflict ?? `conflict-${stash.at}` });
          clearUnsaved(note.path);
          toast(`Changed somewhere else. Your unsaved version was saved as “${fileName(copy.path)}”.`, { duration: 8000 });
          loadNotes();
        } catch (err) {
          if (err instanceof Unauthorized) throw err;
        }
      }
    }
    if (seq !== openSeq) return;
    const mount = async () => {
      if (isBoardPath(note.path)) await mountBoard(text);
      else mountEditor(text, resume, liveDoc);
      applyLook();
    };
    if (grow) {
      await morph(note.path, async () => {
        showScreen();
        await mount();
      });
    } else await mount();
    if (seq !== openSeq) return;
    renderBacklinks(note.path);
    if (text !== content) save();
    else if (offline) setStatus('Offline');
    else setStatus(`Edited ${relative(note.mtime)}`);
    if (line != null) screen.editor.goToLine(line);
    else if (resume) {
      if (!matchMedia('(pointer: coarse)').matches) screen.editor.focus();
      const scroller = document.querySelector('#note-screen .note-scroll');
      scroller.scrollTop = resume.scroll;
      // CodeMirror corrects estimated line heights on its first measurement.
      screen.editor.view.requestMeasure({
        read: () => resume.scroll,
        write: (top) => { if (seq === openSeq) scroller.scrollTop = top; },
      });
      $('note-info').scrollTop = resume.details;
    }
    // Ready to type at the end, except on touch screens where focusing would throw the keyboard up.
    else if (!content.trim() || !matchMedia('(pointer: coarse)').matches) screen.editor.focus(true);
    startPolling();
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    if (seq !== openSeq) return;
    if (err.status === 404 && err.body?.moved_to) {
      // An old link, or a draft's old path.
      const to = err.body.moved_to;
      moveUnsaved(path, to);
      opened.rename(path, to);
      if (location.hash.split('?')[0] === noteHash(path)) history.replaceState(history.state, '', noteHash(to, line));
      return await openNote(to, { line });
    }
    if (switching && screen.editor) {
      // A failed read hasn't displaced the previous tab.
      history.replaceState(history.state, '', screen.path ? noteHash(screen.path) : draftHash(screen.folder, screen.draftId));
      toast(err.status === 404 ? 'That note is gone' : `Can't open: ${err.message}`);
      return;
    }
    toast(err.status === 404 ? 'That note is gone' : `Can't open: ${err.message}`);
    hideScreen();
    navigate(state.folder ? `#/notes/${encodeURIComponent(state.folder)}` : '#/notes');
  } finally {
    if (seq === openSeq) opening = false;
  }
}

/** A new note that becomes a file on its first save, so an abandoned "new note" leaves nothing behind. */
/** The "new note" button: a fresh draft that Back closes. */
// ---------- quick switcher ----------

/**
 * How well `q` matches a note, or 0: the title starting with it beats a word in it starting with it, beats it anywhere
 * in the title or path, beats its letters in order (so "mtg nts" finds "Meeting notes").
 */
function matchScore(q, n) {
  const title = nameKey(n.title);
  const path = nameKey(n.path);
  if (title.startsWith(q)) return 100;
  if (new RegExp(`(^|[\\s/_-])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(title)) return 80;
  if (title.includes(q)) return 60;
  if (path.includes(q)) return 40;
  const letters = q.replace(/\s/g, '');
  let i = 0;
  for (const ch of title) if (ch === letters[i]) i++;
  return i === letters.length ? 20 : 0;
}

/** Cmd/Ctrl+K: jump to any note by typing part of its name (Obsidian's quick switcher). Enter opens; Shift+Enter makes a new note with that name. */
export async function openSwitcher() {
  if (document.querySelector('.switcher')) return;
  if (!state.loaded) await loadNotes();
  const host = document.getElementById('theme') ?? document.body;
  const dlg = document.createElement('dialog');
  dlg.className = 'sink-dialog switcher';
  dlg.innerHTML = `<div class="switcher-body">
  <div class="switcher-input">${ic('search')}<input type="text" placeholder="Find a note" aria-label="Find a note" autocomplete="off" spellcheck="false" /></div>
  <div class="switcher-list" role="listbox"></div>
  <div class="switcher-hint muted small"><kbd>↑</kbd><kbd>↓</kbd> to pick · <kbd>Enter</kbd> to open · <kbd>Shift</kbd>+<kbd>Enter</kbd> new note</div>
</div>`;
  host.append(dlg);
  const input = dlg.querySelector('input');
  const list = dlg.querySelector('.switcher-list');
  let items = [];
  let at = 0;
  const close = () => {
    dlg.close();
    dlg.remove();
  };
  const go = (n) => {
    close();
    if (n) location.hash = noteHash(n.path);
  };
  const create = async (title) => {
    close();
    if (!title.trim()) return;
    try {
      const created = await api.createNote({ folder: state.folder, title: title.trim(), content: `# ${title.trim()}\n\n` });
      await loadNotes();
      location.hash = noteHash(created.path);
    } catch (err) {
      toast(err.message);
    }
  };
  const render = () => {
    const q = nameKey(input.value.trim());
    const opens = opened.read();
    const recency = (n) => Math.max(opens[n.path] ?? 0, n.mtime);
    items = q
      ? state.notes
          .map((n) => ({ n, s: matchScore(q, n) }))
          .filter((x) => x.s)
          .sort((a, b) => b.s - a.s || recency(b.n) - recency(a.n))
          .slice(0, 30)
          .map((x) => x.n)
      : [...state.notes].sort((a, b) => recency(b) - recency(a)).slice(0, 12);
    at = Math.min(at, Math.max(0, items.length - 1));
    list.innerHTML =
      items
        .map(
          (n, i) => `<button type="button" class="switcher-row${i === at ? ' on' : ''}" data-i="${i}" role="option" aria-selected="${i === at}">
  ${ic(isBoardPath(n.path) ? 'draw' : 'description')}<span class="switcher-title">${esc(n.title)}</span><span class="switcher-path">${esc(folderOf(n.path))}</span></button>`,
        )
        .join('') || `<p class="muted small switcher-empty">No note called that. Shift+Enter makes one.</p>`;
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => {
    at = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      at = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(1, items.length);
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey || !items.length) create(input.value);
      else go(items[at]);
    }
  });
  list.addEventListener('click', (e) => {
    const row = e.target.closest('[data-i]');
    if (row) go(items[Number(row.dataset.i)]);
  });
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dlg.addEventListener('mousedown', (e) => e.target === dlg && close());
  render();
  dlg.showModal();
  input.focus();
}

export function newNote() {
  // The folder rides along so the draft (and the grid behind it) stay where you were.
  openFromApp(state.folder ? `#/new?folder=${encodeURIComponent(state.folder)}` : '#/new');
}

export function draftHash(folder, id) {
  return `#/new?${folder ? `folder=${encodeURIComponent(folder)}&` : ''}draft=${id}`;
}

/** New → Clip a web page (or the bookmarklet, which passes the address): the server saves the page's article as a note. */
export async function clipPage(address) {
  // An address from the page's URL could come from any site's link, so it's only clipped once you say so.
  const url = address
    ? (await askConfirm({ title: 'Clip this page?', body: address, action: 'Clip' })) && address
    : await askText({ title: 'Clip a web page', label: 'Page address', action: 'Clip' });
  if (!url) return;
  toast('Clipping…');
  try {
    const created = await api.clip(/^[a-z][a-z\d+.-]*:/i.test(url) ? url : `https://${url}`, state.folder);
    openFromApp(noteHash(created.path));
  } catch (err) {
    toast(`Couldn't clip that page: ${err.message}`);
  }
}

/** Text the next draft starts with (New → From template). */
let draftText = '';

/** Asks which template; resolves to its text with the variables filled in, or null. */
async function chooseTemplate(title = '', { inline = false } = {}) {
  if (!state.loaded) await loadNotes();
  const templates = templatesIn(state.notes);
  const path = await pickFromList({
    title: 'Templates',
    items: templates.map((n) => ({ id: n.path, label: n.title, detail: n.excerpt?.split('\n').find((l) => l.trim()) ?? '' })),
    empty: 'Put notes in a folder called Templates to use them here. {{title}}, {{date}} and {{time}} get filled in.',
  });
  if (!path) return null;
  const note = await api.note(path);
  // Dropped into the middle of a note, its frontmatter would just be text: leave it behind there.
  const text = inline ? note.content.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '') : note.content;
  return fillTemplate(text, { title });
}

/** New → From template: a new note that starts as a filled-in template. */
export async function newFromTemplate() {
  try {
    const text = await chooseTemplate();
    if (text == null) return;
    draftText = text;
    newNote();
  } catch (err) {
    toast(err.message);
  }
}

export async function openDraft({ text = draftText, folder = state.folder, id } = {}) {
  draftText = '';
  // A note still loading doesn't land on top of the draft.
  const seq = ++openSeq;
  const route = location.hash;
  opening = closing = false;
  await closeEditor();
  if (seq !== openSeq) return;
  if (location.hash !== route) {
    // Back and Forward while the draft was saving: it's a note now, and its address says which.
    const path = /^#\/n\/([^?]+)/.exec(location.hash)?.[1];
    return path && openNote(path.split('/').map(decodeURIComponent).join('/'));
  }
  if (validDraftId(id)) {
    await holdNote(id);
    if (seq !== openSeq) return;
    const draft = readNewDraft(id) ?? waiting(draftOwner).find((item) => item.id === id);
    if (draft) ({ folder, text } = draft);
    // Sent since: a new note under its id would be taken for more of that one.
    else id = newId();
  } else id = newId();
  holdNote(id);
  // Clean shared text out of the address once it's in the draft.
  history.replaceState(history.state, '', draftHash(folder, id));
  Object.assign(screen, { path: null, draftId: id, folder, hash: null, saved: '', pinned: false, private: false, color: null, fresh: true, conflictId: null, stashed: null });
  const show = () => {
    showScreen();
    mountEditor(text);
    applyLook();
  };
  if (noteHidden() && desk()) await morph(null, show);
  else show();
  setStatus('');
  screen.editor.focus(true);
  if (text) {
    stashNewDraft();
    save();
  }
}

const noteHidden = () => $('note-screen').hidden;

/**
 * The desktop layouts' version of the phone's card morph: the note grows out of the card it came from and shrinks
 * back into it, as one View Transition between the two. A note with no card on screen (a link, search, a new note)
 * scales in and out on its own. `update` shows or hides the note.
 */
async function morph(path, update) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
  const note = $('note-screen');
  const opening = note.hidden;
  const card = () => {
    if (!path) return null;
    const c = [...document.querySelectorAll('#notes .note-card')].find((el) => el.dataset.path === path);
    const r = c?.getBoundingClientRect();
    return r?.height && r.bottom > 0 && r.top < innerHeight ? c : null;
  };
  const from = opening ? card() : note;
  let to = null;
  if (from) from.style.viewTransitionName = 'sink-note';
  const t = document.startViewTransition(async () => {
    if (from) from.style.viewTransitionName = '';
    await update();
    to = opening ? note : card();
    if (to) to.style.viewTransitionName = 'sink-note';
  });
  t.finished.finally(() => {
    if (to) to.style.viewTransitionName = '';
  });
  await t.updateCallbackDone.catch(() => {});
}

function showScreen() {
  $('note-screen').hidden = false;
  document.body.classList.add('note-open');
}
function hideScreen() {
  $('note-screen').hidden = true;
  document.body.classList.remove('note-open');
}

/** Saves now if there's anything unsaved; resolves when the file is written (or the save failed). */
async function flush() {
  clearTimeout(screen.timer);
  if (screen.saving) await screen.saving;
  if (dirty()) await save();
}

/** Saves the open note before the page reloads; false if there's still something unsaved. */
export async function saveForReload() {
  await flush();
  return !dirty();
}

function save() {
  clearTimeout(screen.timer);
  if (screen.saving) {
    // One save at a time; the latest text goes in the next one.
    screen.timer = setTimeout(save, SAVE_DELAY);
    return screen.saving;
  }
  screen.saving = doSave().finally(() => (screen.saving = null));
  return screen.saving;
}

/** Nothing written yet: only whitespace, a bare heading mark, or a /command being typed. */
const blank = (text) => !text.replace(/(^|\s)\/[\w-]*$/, '').replace(/^#+[ \t]*$/gm, '').trim();
export const draftTitle = (text) =>
  cut(/^#\s+(.+)$/m.exec(text)?.[1] ?? cut(text.trim().split('\n')[0].replace(/^[-*+]\s+(\[.\]\s+)?|^#+\s+/g, ''), 60), 200);

async function doSave() {
  if (!screen.editor) return;
  const session = live();
  if (session) {
    if ((await session.flush()) && screen.live === session && !session.pending()) {
      screen.saved = screen.editor.getText();
      clearLiveDraft();
    }
    return;
  }
  const text = screen.editor.getText();
  if (text === screen.saved) return setStatus('Saved');
  if (screen.deletedGuid) return resolveConflict(text, null);
  // A draft becomes a file only once it has some words.
  if (!screen.path && blank(text)) return setStatus('');
  setStatus('Saving…');
  try {
    if (!screen.path) {
      const created = await api.createNote({ folder: screen.folder, title: draftTitle(text), content: text, client_id: screen.draftId });
      clearNewDraft();
      renderDrafts();
      // An earlier try had got through: `content` is what it saved, and the rest is still to save.
      const saved = normalizeLineEndings(created.content ?? text);
      Object.assign(screen, { path: created.path, hash: created.hash, saved });
      holdNote(created.path);
      rememberRevision(created.mtime);
      if (location.hash === draftHash(screen.folder, screen.draftId)) history.replaceState(history.state, '', noteHash(created.path));
      applyLook();
      // A file now: open to live editing (anything typed while it was being made is sent along when it connects).
      screen.live?.start({ text: saved, hash: created.hash });
    } else {
      const saved = await api.saveNote(screen.path, text, screen.hash);
      Object.assign(screen, { hash: saved.hash, saved: text });
      rememberRevision(saved.mtime);
    }
    afterSave();
  } catch (err) {
    const switched = err instanceof ApiError && err.status === 412;
    if (!screen.path && (err instanceof Unauthorized || unreachable(err) || switched)) queueNewDraft();
    if (err instanceof Unauthorized) throw err;
    if (switched) {
      // Kept for the account it was written in, and sent when that one is back.
      if (screen.path) stashUnsaved();
      return setStatus('Not saved: signed in as someone else', 'error');
    }
    if (err instanceof ApiError && err.status === 409 && err.body?.current) return resolveConflict(text, err.body.current);
    if (err instanceof ApiError && err.status === 409 && err.body?.moved_to && screen.path) {
      follow(screen.path, err.body.moved_to);
      screen.timer = setTimeout(save);
      return;
    }
    if (err instanceof ApiError && err.status === 409 && screen.path) return resolveConflict(text, null);
    // NAS down or offline: keep the text locally and keep trying.
    screen.failures++;
    setStatus(navigator.onLine ? "Can't save, retrying" : 'Offline, will save', 'error');
    if (screen.path) stashUnsaved();
    screen.timer = setTimeout(save, Math.min(30_000, 2000 * 2 ** Math.min(screen.failures, 4)));
  }
}

function afterSave() {
  screen.failures = 0;
  clearTimeout(screen.timer);
  if (dirty()) {
    stashUnsaved();
    setStatus('Editing…');
    screen.timer = setTimeout(save, SAVE_DELAY);
  } else {
    clearSaved();
    setStatus('Saved');
  }
}

function conflictTitle(path) {
  const stamp = new Date().toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/[/:,]/g, '-');
  return `${cut(fileName(path), 140)} (conflict ${stamp})${isBoardPath(path) ? '.excalidraw' : ''}`;
}

/**
 * The file changed elsewhere since we loaded it. Their version wins the file; ours is kept as a sibling note,
 * so nothing is lost and nothing is merged wrongly.
 */
async function resolveConflict(mine, current) {
  if (current) current.content = normalizeLineEndings(current.content);
  if (current && current.content === mine) {
    Object.assign(screen, { hash: current.hash, saved: mine, conflictId: null });
    rememberRevision(current.mtime);
    return afterSave();
  }
  buzz('warn');
  try {
    // What's in the editor now, including anything typed while the save was out.
    mine = screen.editor.getText();
    const path = screen.path;
    screen.conflictId ??= `conflict-${newId()}`;
    const copy = await createOnce({ folder: screen.folder, title: conflictTitle(path), content: mine, client_id: screen.conflictId });
    screen.conflictId = null;
    clearUnsaved(path);
    if (current && screen.editor.getText() === mine) {
      Object.assign(screen, { hash: current.hash, saved: current.content, pinned: current.pinned, private: current.private, color: current.color });
      rememberRevision(current.mtime);
      screen.editor.setText(current.content);
    } else {
      // The original was deleted, or more text arrived while creating the copy. Keep editing the copy.
      if (location.hash.split('?')[0] === noteHash(path)) history.replaceState(history.state, '', noteHash(copy.path));
      Object.assign(screen, { path: copy.path, hash: copy.hash, saved: mine, pinned: copy.pinned, private: copy.private, color: copy.color, deletedGuid: null });
      rememberRevision(copy.mtime);
    }
    applyLook();
    toast(`Changed somewhere else. Your version was saved as “${fileName(copy.path)}”.`, { duration: 8000 });
    buzz('confirm');
    afterSave();
    loadNotes();
  } catch (err) {
    setStatus("Can't save", 'error');
    stashUnsaved();
    toast(`Conflict, and couldn't save a copy: ${err.message}`);
  }
}

/** Picks up edits made elsewhere while the note sits open and untouched. */
/** The open note, fetched again: a newer version from elsewhere replaces it unless there are unsaved edits. */
async function refreshOpenNote() {
  // Live, the server sends changes as they happen.
  if (live() || !screen.editor || !screen.path || dirty() || screen.saving || document.hidden) return;
  const { editor, path, hash, deletedGuid } = screen;
  try {
    const note = await api.note(path);
    // Only if nothing happened meanwhile: another note opened, a save landed, or typing started.
    if (live() || screen.editor !== editor || screen.path !== path || screen.hash !== hash ||
        screen.deletedGuid !== deletedGuid || screen.saving || dirty()) return;
    if (deletedGuid) {
      // A different note can occupy this path. Don't show or edit it unless the live document matches.
      screen.live = startLive({ expectedGuid: deletedGuid, restored: note });
      editor.view.dispatch({ effects: liveExtension.reconfigure(screen.live.extension) });
      return;
    }
    if (note.hash === hash) return;
    const content = normalizeLineEndings(note.content);
    Object.assign(screen, { hash: note.hash, saved: content, pinned: note.pinned, private: note.private, color: note.color });
    rememberRevision(note.mtime);
    if (editor.getText() !== content) editor.setText(content);
    applyLook();
    setStatus(`Updated ${relative(note.mtime)}`);
  } catch (err) {
    followMoved(path)(err);
  }
}

function startPolling() {
  clearInterval(screen.poll);
  screen.poll = setInterval(refreshOpenNote, POLL_MS);
}

// ---------- live changes ----------

/**
 * The server's change stream (/api/events): another device's edit shows up here at once instead of on the next poll.
 * The grid, todos and the open note refresh; the browser reconnects by itself if the stream drops.
 */
let changeTimer;
let changes = null;
let lastChange = '';
// The stream was up and dropped: renames made since aren't known yet.
let missingChanges = false;

/** Moved elsewhere (another tab, the phone, Obsidian): follow it, or the next save would hit the old path. */
function follow(from, path) {
  repathRevision(from, path);
  moveUnsaved(from, path);
  if (!screen.path || screen.path !== from) return;
  opened.rename(from, path);
  Object.assign(screen, { path, folder: folderOf(path) });
  history.replaceState(history.state, '', noteHash(path));
  applyLook();
  // Back from a dropped connection, the live session can look at the old path, and call it deleted, before this.
  if (screen.deletedGuid && screen.editor) {
    screen.live = startLive({ expectedGuid: screen.deletedGuid });
    // The draft here is this tab's own: it can go once it's sent.
    if (rawUnsaved(screen.path) === screen.stashed) screen.restoredLiveDraft = screen.stashed;
    screen.editor.view.dispatch({ effects: liveExtension.reconfigure(screen.live.extension) });
  }
}

/** The server said the open note isn't at `path`, and maybe where it went. */
const followMoved = (path) => (err) => {
  if (err.body?.moved_to && screen.editor && screen.path === path) follow(path, err.body.moved_to);
};

/** A move heard of late: by now the old name can be a newer note's, and what's unsent there made on that one. */
async function followLate(from, path) {
  const base = screen.path === from ? screen.hash : readUnsaved(from)?.base;
  const hash = (path) => api.note(path).then((note) => note.hash, () => null);
  if (base && (await hash(from)) === base && (await hash(path)) !== base) return;
  follow(from, path);
}

/** Starts listening, once signed in (a signed-out stream is refused and the browser gives up on it). */
export function listenForChanges(again = false) {
  if ((changes && !again) || typeof EventSource === 'undefined') return;
  // The browser says where it got to when it reconnects by itself, but not in a stream opened anew.
  const source = (changes = new EventSource(`/api/events${lastChange && `?since=${lastChange}`}`));
  const status = (state) => document.dispatchEvent(new CustomEvent('sink:sync', { detail: state }));
  source.addEventListener('error', () => {
    missingChanges = !!lastChange;
    status('reconnecting');
    // The browser retries a dropped connection, but not one that got an error (a proxy's 502 while Sink restarts).
    if (source.readyState === 2) setTimeout(listenForChanges, 5000, true);
  });
  if (!again) window.addEventListener('online', retryPendingMeta);
  source.addEventListener('change', (e) => {
    lastChange = e.lastEventId;
    let change;
    try {
      change = JSON.parse(e.data);
    } catch {
      return;
    }
    if (change.type === 'note.deleted') recentRevisions.delete(change.path);
    const show = () => {
      if (screen.path && (change.path === screen.path || change.from === screen.path)) refreshOpenNote();
      else if (screen.editor && change.path) screen.editor.refreshEmbed?.(change.from ?? change.path);
      refreshSoon();
    };
    if (change.type === 'note.moved') {
      // One at a time: a note can have moved twice.
      if (missingChanges) return void (following = following.then(() => followLate(change.from, change.path)).then(show, show));
      follow(change.from, change.path);
    }
    show();
  });
  let following = Promise.resolve();
  // Every connection starts with "ready". After the first, the stream dropped and came back, and whatever changed
  // in between was never sent: catch up on everything shown.
  let connected = again;
  source.addEventListener('ready', async (e) => {
    lastChange = e.lastEventId;
    await following;
    missingChanges = false;
    status('online');
    retryPendingMeta();
    replayOutbox();
    if (!connected) return void (connected = true);
    if (screen.path) refreshOpenNote();
    refreshSoon();
  });
  if (again) return;
  document.addEventListener('visibilitychange', () => {
    if (screen.deletedGuid && !document.hidden) refreshOpenNote();
  });
}
/** The grid and todos refresh after a change; a burst of autosaves is one refresh. */
function refreshSoon() {
  clearTimeout(changeTimer);
  changeTimer = setTimeout(async () => {
    await loadNotes();
    if (!$('todos')?.hidden) loadTodos();
    else loadTodoBadge();
  }, 400);
}

/**
 * "Linked mentions" under the note: the notes that link here, each with the lines that do. "Unlinked mentions" follow
 * (slower, it reads notes), collapsed; they come back open after a "Link" press.
 */
async function renderBacklinks(path, { open = false } = {}) {
  const box = $('note-links');
  box.hidden = true;
  box.innerHTML = '';
  if (isBoardPath(path)) return;
  const fetch = (call) => call(path).then(({ items }) => items, () => []);
  const links = await fetch(api.backlinks);
  const show = (mentions) => {
    // Still on this note, and there's something to show.
    if (screen.path !== path) return;
    const icon = ic('description');
    box.innerHTML = (links.length ? backlinksHtml(links, { href: noteHash, icon }) : '') + mentionsHtml(mentions, { href: noteHash, icon, open });
    box.hidden = !box.innerHTML;
  };
  show([]);
  show(await fetch(api.mentions));
}

/** A "Link" press: the mention becomes `[[…]]` in the note that has it, unless that note changed since the list. */
async function linkMention(path, { src, hash, start, text }) {
  try {
    await api.linkMention(src, path, start, text, hash);
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(err instanceof ApiError && err.status === 409 ? 'That note changed. Try again.' : err.message);
  }
  if (screen.path === path) renderBacklinks(path, { open: true });
}
/** Resolves to the closed note's path, if it has one. */
async function closeEditor() {
  if (!screen.editor) return void holdNote(null);
  clearInterval(screen.poll);
  await flush();
  // Another open or close finished it while the save was out.
  if (!screen.editor) return;
  let trashed = false;
  if (dirty() && screen.path) {
    stashUnsaved(true);
    const revision = recentRevisions.get(screen.path);
    const snapshot = live()?.snapshot();
    if (revision && snapshot && rawUnsaved(screen.path) === screen.stashed) {
      revision.liveDraft = { stash: rawUnsaved(screen.path), snapshot, base: { hash: screen.hash, content: screen.saved } };
    }
  }
  else if (dirty() && !blank(screen.editor.getText())) {
    if (stashNewDraft()) {
      renderDrafts();
      const hash = draftHash(screen.folder, screen.draftId);
      toast('Your note hasn’t synced yet. This tab is keeping the draft.', {
        action: 'Resume',
        onAction: () => openFromApp(hash),
        duration: 0,
      });
    } else toast('Couldn’t save the draft in this browser.');
  }
  // A note started here and emptied again before leaving isn't one: don't leave an empty "Untitled" behind.
  else if (screen.fresh && screen.path && blank(screen.editor.getText())) {
    trashed = true;
    await api.trashNote(screen.path).catch(() => {});
  }
  rememberTab();
  clearTimeout(screen.timer);
  screen.live?.destroy();
  screen.live = null;
  screen.deletedGuid = null;
  renderPeople($('note-people'), []);
  screen.editor.destroy({ path: trashed ? null : screen.path, folder: screen.folder });
  screen.editor = null;
  const { path } = screen;
  screen.path = null;
  holdNote(null);
  document.dispatchEvent(new CustomEvent('sink:outbox'));
  $('note-links').hidden = true;
  $('note-screen').classList.remove('expanded');
  $('note-expand').querySelector('m3e-icon').setAttribute('name', 'open_in_full');
  announce();
  return path;
}

export async function closeNote() {
  // A note still loading stays shut.
  const seq = ++openSeq;
  opening = false;
  closing = true;
  if (desk() && !tabbed() && !noteHidden()) {
    // Shrinks back into its card while it still has its words; the editor goes once it's out of sight.
    const path = screen.path;
    await flush();
    // Another note opened meanwhile takes over the screen, and closes this one itself.
    if (seq !== openSeq) return;
    await morph(path, () => seq === openSeq && hideScreen());
    if (seq !== openSeq) return;
  }
  const path = await closeEditor();
  if (seq !== openSeq) return;
  closing = false;
  const free = () => !document.activeElement || document.activeElement === document.body || document.activeElement.closest('#note-screen');
  const refocus = () => path && free() && focusCard(path);
  hideScreen();
  refocus();
  await loadNotes();
  // A new note has a card only now.
  if (seq === openSeq) refocus();
}

export const noteIsOpen = () => opening || !$('note-screen').hidden;

async function setMeta(changes, toggle = false) {
  await flush();
  if (!screen.path) {
    // A draft gets saved first so there's a file to pin.
    if (!screen.editor.getText().trim()) return toast('Write something first');
    await save();
    if (!screen.path) return;
  }
  await changeMeta(screen.path, changes, toggle);
}

async function writeMeta(path, changes, owner) {
  if (screen.path === path && screen.saving) await screen.saving;
  // Don't invalidate an unsaved body draft, but a stale stash whose text is already saved is not an edit.
  const raw = owner === undefined ? null : rawUnsaved(path, owner);
  const draft = parseUnsaved(raw);
  if (draft) {
    if (screen.path === path && dirty()) return false;
    const note = await api.note(path);
    if (normalizeLineEndings(draft.text) !== normalizeLineEndings(note.content) || rawUnsaved(path, owner) !== raw) return false;
  }
  const clearSavedDraft = () => {
    if (draft && rawUnsaved(path, owner) === raw) clearUnsaved(path, owner);
  };
  const patch = owner === undefined ? changes : { ...changes, expected_subject: owner };
  if (screen.path !== path) {
    await api.noteMeta(path, patch);
    clearSavedDraft();
    await loadNotes();
    return true;
  }
  // Queued, it goes once the text has saved; with no queue to wait in, it goes now.
  if (owner !== undefined && (screen.saving || (isQueuedMeta(changes) && dirty()))) return false;
  // Hold autosave until the new hash is in, or a save with the old one would be a conflict.
  clearTimeout(screen.timer);
  const editor = screen.editor;
  const run = (async () => {
    const meta = await api.noteMeta(path, patch);
    clearSavedDraft();
    const note = await api.note(meta.path);
    if (screen.editor !== editor || screen.path !== path) return;
    note.content = normalizeLineEndings(note.content);
    // Live, the new frontmatter arrives like anyone's change.
    if (live()) {
      cacheRevision(note);
      Object.assign(screen, { pinned: note.pinned, private: note.private, color: note.color });
      return applyLook();
    }
    // Typed meanwhile: keep that body under the server's new frontmatter, so the next save doesn't undo the change.
    const current = loadingText.read(screen.editor, screen.saved);
    const text = current !== screen.saved ? frontmatterOf(note.content) + bodyOf(current) : note.content;
    Object.assign(screen, { hash: note.hash, saved: note.content, pinned: note.pinned, private: note.private, color: note.color });
    rememberRevision(note.mtime);
    if (text !== current) loadingText.replace(screen.editor, text);
    applyLook();
  })();
  screen.saving = run.catch(() => {}).finally(() => (screen.saving = null));
  try {
    await run;
    return true;
  } finally {
    if (dirty()) save();
  }
}

const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const frontmatterOf = (text) => FRONTMATTER.exec(text)?.[0] ?? '';
const bodyOf = (text) => text.slice(frontmatterOf(text).length);

/** Pin, private and colour read from YAML frontmatter (mirrors server/src/notes.ts readFrontmatter). */
function frontmatterMeta(text) {
  const m = FRONTMATTER.exec(text);
  const out = { pinned: false, private: false, color: null };
  if (!m) return out;
  const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\w[\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const val = unquote(kv[2]);
    if (kv[1] === 'pinned') out.pinned = /^(true|yes|1)$/i.test(val);
    if (kv[1] === 'private') out.private = /^(true|yes|1)$/i.test(val);
    if (kv[1] === 'color') {
      const c = val.toLowerCase();
      if (COLORS.includes(c)) out.color = c;
    }
  }
  return out;
}

/** Keeps the open note's pin, tint and privacy look in step when frontmatter changes in the editor (e.g. live sync). */
function syncLookFromText(text) {
  const fm = frontmatterOf(text);
  if (fm === screen.frontmatter) return;
  screen.frontmatter = fm;
  const meta = frontmatterMeta(text);
  if (meta.pinned === screen.pinned && meta.private === screen.private && meta.color === screen.color) return;
  Object.assign(screen, meta);
  applyLook();
}

function wireScreen() {
  const back = () => {
    // Tabs: a note is one of several open pages, so history could be any of them; the grid is where back goes.
    if ($('app').dataset.layout === 'tabs') openedInApp = false;
    if (openedInApp) {
      openedInApp = false;
      history.back();
    } else navigate(screen.folder ? `#/notes/${encodeURIComponent(screen.folder)}` : '#/notes');
  };
  $('note-back').addEventListener('click', back);
  $('note-scrim').addEventListener('click', back);
  $('note-archive-quick').addEventListener('click', () => $('note-archive').click());
  $('note-history-quick').addEventListener('click', () => $('note-history').click());
  $('note-expand').addEventListener('click', () => {
    const on = $('note-screen').classList.toggle('expanded');
    $('note-expand').querySelector('m3e-icon').setAttribute('name', on ? 'close_fullscreen' : 'open_in_full');
    $('note-expand').title = on ? 'Exit full screen' : 'Full screen';
  });
  $('note-format').addEventListener('click', (e) => {
    const kind = e.target.closest('[data-format]')?.dataset.format;
    if (kind === 'image') $('note-image-file').click();
    else if (kind) formatNote(kind);
  });
  $('note-image-file').addEventListener('change', (e) => {
    insertImages([...e.target.files]);
    e.target.value = '';
  });
  // The empty page below the text is part of the note: clicking it puts the cursor at the end, like Keep.
  document.querySelector('#note-screen .note-scroll').addEventListener('mousedown', (e) => {
    if (!screen.editor || isBoardPath(screen.path) || e.button !== 0 || e.defaultPrevented) return;
    if (e.target !== e.currentTarget && e.target !== $('note-editor')) return;
    e.preventDefault();
    screen.editor.focus(true);
  });
  $('note-screen').addEventListener('keydown', (e) => {
    // Excalidraw uses Escape itself (leave a tool, deselect), so it never closes a board. When the editor used it
    // (closing its / or [[ menu, which is gone from the page by now) it's handled; an open palette closes first.
    if (e.key === 'Escape' && !e.defaultPrevented && !isBoardPath(screen.path)) {
      e.preventDefault();
      if (!$('note-colors').hidden) $('note-colors').hidden = true;
      else back();
    }
    if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      flush();
    }
  });
  $('note-pin').addEventListener('click', toggleOpenPin);
  // Private: assistants (MCP) and the browser extension can't see the note, its todos or what only it embeds.
  $('note-private').addEventListener('click', async () => {
    const hide = !screen.private;
    await setMeta({ private: hide });
    if (screen.private === hide) toast(hide ? 'Hidden from AI assistants' : 'AI assistants can see this note');
  });
  $('note-palette').addEventListener('click', () => {
    const colors = $('note-colors');
    // On wider screens it's a popover under the button (see style.css); phones show it as a row under the bar.
    const r = $('note-palette').getBoundingClientRect();
    Object.assign(colors.style, { top: `${r.bottom + 4}px`, right: `${Math.max(8, innerWidth - r.right - 8)}px` });
    colors.hidden = !colors.hidden;
  });
  document.addEventListener('click', (e) => {
    if (!$('note-colors').hidden && !e.target.closest('#note-colors, #note-palette')) $('note-colors').hidden = true;
  });
  $('note-colors').innerHTML =
    `<button data-color="" class="note-swatch none" aria-label="No colour">${ic('format_color_reset')}</button>` +
    COLORS.map((c) => `<button data-color="${c}" class="note-swatch c-${c}" aria-label="${c}" title="${c}"></button>`).join('');
  $('note-colors').addEventListener('click', (e) => {
    const b = e.target.closest('[data-color]');
    if (!b) return;
    $('note-colors').hidden = true;
    setMeta({ color: b.dataset.color || null });
  });

  // Keep's Archive: one tap moves the note into Archive/ and goes back to the grid, with Undo. In Archive, it
  // moves the note back to the top level.
  // The less used actions live in a menu under ⋮, so the bar fits a phone.
  const menu = $('note-menu');
  const closeMenu = () => {
    menu.hidden = true;
    $('note-more').setAttribute('aria-expanded', 'false');
  };
  $('note-more').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!menu.hidden) return closeMenu();
    const r = $('note-more').getBoundingClientRect();
    Object.assign(menu.style, { left: 'auto', right: `${innerWidth - r.right}px`, top: `${r.bottom + 4}px` });
    menu.hidden = false;
    fitMenu(menu);
    $('note-more').setAttribute('aria-expanded', 'true');
    menu.querySelector('button')?.focus();
  });
  menu.addEventListener('click', closeMenu);
  document.addEventListener('click', (e) => !menu.hidden && !e.target.closest('#note-menu') && closeMenu());
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    closeMenu();
    $('note-more').focus();
  });

  $('note-archive').addEventListener('click', async () => {
    await flush();
    if (!screen.path) return toast('Write something first');
    const from = screen.path;
    const archived = /^archive\//i.test(from);
    const moved = await moveNoteTo(from, archived ? '' : 'Archive');
    if (!moved) return;
    if (relocate(from, moved)) {
      // Back to the grid it came from, not into Archive.
      screen.folder = folderOf(from);
      back();
    }
    await loadNotes();
    toast(archived ? 'Unarchived' : 'Archived', {
      action: 'Undo',
      onAction: async () => {
        await moveNoteTo(moved, folderOf(from));
        await loadNotes();
      },
    });
  });

  $('note-move').addEventListener('click', async () => {
    await flush();
    if (!screen.path) return toast('Write something first');
    const dest = await pickFolder({
      title: `Move “${fileName(screen.path)}” to…`,
      folders: state.folders.filter(shownFolder),
      current: screen.folder,
      createFolder: (path) => api.createFolder(path),
    });
    if (dest === null || dest === screen.folder) return;
    const from = screen.path;
    const moved = await moveNoteTo(from, dest);
    if (moved) {
      relocate(from, moved);
      toast(`Moved to ${dest ? dest.split('/').pop() : 'Notes'}`);
    }
  });
  // Saved first, so the copy has what's on screen; then the copy opens, and Back returns to the original.
  $('note-duplicate').addEventListener('click', async () => {
    await flush();
    if (!screen.path) return toast('Write something first');
    try {
      const copy = await api.duplicateNote(screen.path);
      loadNotes();
      navigate(noteHash(copy.path));
      toast('Copy made');
    } catch (err) {
      toast(err.message);
    }
  });
  $('note-filename').addEventListener('click', () => $('note-rename').click());
  onLinkMention($('note-links'), (m) => linkMention(screen.path, m));
  $('note-rename').addEventListener('click', async () => {
    await flush();
    if (!screen.path) return toast('Write something first');
    const ext = isBoardPath(screen.path) ? '.excalidraw.md' : '.md';
    const name = await askText({ title: 'Rename', value: screen.path.split('/').pop().slice(0, -ext.length), action: 'Rename' });
    if (!name) return;
    const from = screen.path;
    const to = (screen.folder ? screen.folder + '/' : '') + name.replace(/(\.excalidraw)?\.md$/i, '') + ext;
    if (to === from) return;
    try {
      const { path } = await api.moveNote(from, to);
      repathRevision(from, path);
      moveUnsaved(from, path);
      opened.rename(from, path);
      relocate(from, path);
    } catch (err) {
      toast(err.status === 409 ? `There's already a note called “${name}” here` : err.status === 400 ? 'Names can’t start with a dot or contain # ^ [ ] \\ : * ? " < > |' : err.message);
    }
  });

  $('note-share').addEventListener('click', async () => {
    if (!screen.path || !screen.editor) return;
    await flush();
    const path = screen.path;
    const view = (s) =>
      s.id && {
        url: `${location.origin}/s/${s.id}`,
        editable: s.editable,
        edited: s.edited_by ? `Last edited through the link by ${s.edited_by}, ${relative(s.edited_at)}` : '',
      };
    let shared = null;
    let published;
    try {
      const [s, { handle }, note] = await Promise.all([api.shareOf(path), api.publishInfo(), api.note(path)]);
      shared = view(s);
      published = { on: note.publish, searchable: note.searchable, url: handle && `${location.origin}/public/${handle}/${path.replace(/\.md$/i, '').split('/').map(encodeURIComponent).join('/')}` };
    } catch (err) {
      return toast(err.message);
    }
    await shareNote({
      title: screen.path.split('/').pop().replace(/\.md$/i, ''),
      shared,
      share: async (editable) => view(await api.share(path, editable)),
      unshare: () => api.unshare(path),
      published,
      publish: async (change) => {
        await setMeta({ ...('on' in change && { publish: change.on }), ...('searchable' in change && { searchable: change.searchable }) });
        return Object.assign(published, change);
      },
    });
  });

  $('note-history').addEventListener('click', async () => {
    if (!screen.path || !screen.editor) return;
    await flush();
    const path = screen.path;
    let versions;
    try {
      ({ items: versions } = await api.versions(path));
    } catch (err) {
      return toast(err.message);
    }
    const when = (at) =>
      new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const text = await pickVersion({ versions, current: screen.editor.getText(), load: (id) => api.version(path, id), when });
    if (text == null || screen.path !== path) return;
    if (live()) {
      // An edit like any other, so everyone in the note sees it; the text it replaces is kept as a version.
      screen.live.keepVersion();
      const { view } = screen.editor;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
      await flush();
      setStatus('Restored');
      return toast('Restored that version. The text it replaced is in the history too.');
    }
    try {
      // keep_version: what's here now becomes a version too, so a restore can itself be undone from this list.
      const saved = await api.saveNote(path, text, screen.hash, {}, { keep_version: true });
      Object.assign(screen, { hash: saved.hash, saved: text });
      rememberRevision(saved.mtime);
      screen.editor.setText(text);
      setStatus('Restored');
      toast('Restored that version. The text it replaced is in the history too.');
    } catch (err) {
      toast(err.status === 409 ? 'This note changed elsewhere just now. Try again.' : err.message);
    }
  });

  $('note-find').addEventListener('click', () => screen.editor.format('find'));

  $('note-download').addEventListener('click', () => {
    const blob = new Blob([screen.editor.getText()], { type: 'text/markdown' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: screen.path ? screen.path.split('/').pop() : 'note.md' });
    a.click();
    URL.revokeObjectURL(a.href);
  });

  $('note-delete').addEventListener('click', async () => {
    // Its first save may be making the file right now.
    if (!screen.path) await screen.saving;
    if (!screen.path) {
      clearNewDraft();
      screen.editor.setText('');
      Object.assign(screen, { saved: '' });
      return back();
    }
    // No "are you sure?": the snackbar's Undo (and the Trash page) put it back.
    await flush();
    const { path, editor } = screen;
    if (dirty()) stashUnsaved();
    const left = rawUnsaved(path);
    try {
      const { trashed_to } = await api.trashNote(path);
      recentRevisions.delete(path);
      clearUnsaved(path);
      toast('Moved to trash', { action: 'Undo', onAction: () => restore(trashed_to, left) });
      // Unless you've gone somewhere else while it was on its way.
      if (screen.editor === editor) {
        screen.saved = editor.getText();
        back();
      }
      loadNotes();
    } catch (err) {
      toast(err.message);
    }
  });

  // Last chance for unsaved text when the tab closes: a keepalive request outlives the page.
  window.addEventListener('pagehide', () => {
    if (!dirty()) return;
    if (!screen.path) return void (blank(screen.editor.getText()) || queueNewDraft());
    if (live()) {
      // Changes go out as they're made, but a connection can be dead for a while before the page is told.
      if (!screen.live.connected || !screen.live.bound || screen.live.unconfirmed) stashUnsaved(true);
      return;
    }
    stashUnsaved(true);
    if (screen.deletedGuid) return;
    api.saveNote(screen.path, screen.editor.getText(), screen.hash, { keepalive: true }).catch(() => {});
  });
}

// ---------- trash ----------

const trashState = { items: [], days: 0, loaded: false };

/** `draft`: edits to it that never reached the server, to send now. */
async function restore(trashPath, draft) {
  try {
    const restored = await api.restoreNote(trashPath);
    if (draft && rawUnsaved(restored.path) == null) {
      try {
        localStorage.setItem(draftKey(restored.path), draft);
      } catch {}
      replayOutbox();
    }
    toast(`Restored “${restored.title ?? restored.path.split('/').pop()}”`);
    await loadNotes();
    if (!$('trash').hidden) loadTrash();
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(`Couldn't restore: ${err.message}`);
  }
}

export async function loadTrash() {
  try {
    const { items, days } = await api.trash();
    Object.assign(trashState, { items, days, loaded: true });
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(`Can't load the trash: ${err.message}`);
  }
  renderTrash();
}

function renderTrash() {
  if ($('trash').hidden) return;
  const { items, days, loaded } = trashState;
  $('trash-info').textContent = days ? `Notes deleted in Sink are removed for good after ${days} days.` : 'Notes stay here until you empty the trash.';
  $('trash-empty').hidden = !items.length;
  $('trash-none').hidden = !loaded || items.length > 0;
  $('trash-list').innerHTML = items
    .map((t) => {
      const folder = folderOf(t.original);
      return `<article class="trash-row" data-trash="${esc(t.path)}">
  <span class="trash-icon">${ic(isBoardPath(t.original) ? 'draw' : isPdf(t.original) ? 'picture_as_pdf' : /\.md$/i.test(t.original) ? 'description' : 'folder')}</span>
  <div class="grow">
    <div class="trash-title">${esc(t.title)}</div>
    ${t.excerpt ? `<div class="muted small trash-excerpt">${esc(t.excerpt.split('\n').slice(0, 2).join(' · '))}</div>` : ''}
    <div class="muted small">${folder ? `${ic('folder')}${esc(folder)} · ` : ''}deleted ${relative(t.deleted_at)}</div>
  </div>
  <m3e-button data-restore variant="tonal" size="small">Put back</m3e-button>
  <m3e-icon-button data-forever aria-label="Delete for good" title="Delete for good">${ic('delete_forever')}</m3e-icon-button>
</article>`;
    })
    .join('');
}

function wireTrash() {
  $('trash-list').addEventListener('click', async (e) => {
    const row = e.target.closest('[data-trash]');
    if (!row) return;
    const path = row.dataset.trash;
    if (e.target.closest('[data-restore]')) return restore(path);
    if (e.target.closest('[data-forever]')) {
      const item = trashState.items.find((t) => t.path === path);
      if (!(await askConfirm({ title: `Delete “${item?.title ?? fileName(path)}” for good?`, body: "This can't be undone.", action: 'Delete', danger: true }))) return;
      try {
        await api.deleteForever(path);
        loadTrash();
      } catch (err) {
        toast(err.message);
      }
    }
  });
  $('trash-empty').addEventListener('click', async () => {
    const n = trashState.items.length;
    if (!(await askConfirm({ title: `Delete ${n === 1 ? 'this note' : `all ${n} notes`} in the trash for good?`, body: "This can't be undone.", action: 'Delete', danger: true }))) return;
    try {
      await api.emptyTrash();
      toast('Trash emptied');
      loadTrash();
    } catch (err) {
      toast(err.message);
    }
  });
}

// ---------- todos ----------

const todoState = { open: [], done: null, today: '' };

export async function loadTodos() {
  try {
    const { todos, today, truncated } = await api.todos('open');
    // Said once when the list first outgrows what the server returns, not at every refresh.
    if (truncated && !todoState.truncated) toast(`Only the first ${todos.length} todos are shown`);
    todoState.truncated = !!truncated;
    todoState.open = todos;
    todoState.today = today;
    if (todoState.done) todoState.done = (await api.todos('done')).todos;
    loadTodoBadge();
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(`Can't load todos: ${err.message}`);
  }
  renderTodos();
}

let todoBadge = 0;

/** Overdue plus today's count on the Todos tab, so it shows from anywhere. */
export async function loadTodoBadge() {
  try {
    const { overdue, today } = await api.todoCount();
    todoBadge = overdue + today;
  } catch {
    return;
  }
  paintTodoBadge();
}

export function paintTodoBadge() {
  for (const a of document.querySelectorAll('a[href="#/todos"]')) {
    let badge = a.querySelector('.tab-badge');
    if (!todoBadge) {
      badge?.remove();
      continue;
    }
    if (!badge) a.append((badge = Object.assign(document.createElement('span'), { className: 'tab-badge' })));
    badge.textContent = todoBadge > 99 ? '99+' : String(todoBadge);
  }
}

const shortDate = (iso) => new Date(`${iso}T12:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

/** "Added for Tue 3 Nov, 6 pm" when quick add read a date off the text. */
/** Adds a todo, or keeps it to send later if the server can't be reached. */
async function addTodo(body) {
  const id = newId();
  const once = { ...body, client_id: id };
  try {
    return await api.addTodo(once);
  } catch (err) {
    if (draftOwner == null || !unreachable(err)) throw err;
    // Sent tomorrow, its "tomorrow" still means the day after today.
    queue(draftOwner, id, { kind: 'todo', body: { ...once, today: new Date().toLocaleDateString('sv') } });
    return { queued: true };
  }
}

function addedMessage({ path, due, time, queued }) {
  if (queued) return 'Kept here, and added once the server can be reached';
  const where = path === 'Todo.md' ? '' : ` to ${fileName(path)}`;
  if (!due) return `Added${where || ' to Todo.md'}`;
  const at = time ? `, ${new Date(`${due}T${time.padStart(5, '0')}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : '';
  return `Added${where} for ${dueLabel(due) === 'Today' ? 'today' : shortDate(due)}${at}`;
}

function dueLabel(due) {
  if (!due) return '';
  const today = todoState.today;
  const days = Math.round((Date.parse(due) - Date.parse(today)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  if (days > 1 && days < 7) return new Date(`${due}T12:00`).toLocaleDateString(undefined, { weekday: 'long' });
  return new Date(`${due}T12:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** One-tap dates for rescheduling, counted from the server's today (the user's time zone, not the browser's). */
function quickDates() {
  const today = todoState.today;
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  return [
    { label: 'Today', due: today, icon: 'today' },
    { label: 'Tomorrow', due: addDays(today, 1), icon: 'wb_sunny' },
    // Next Monday, a week away if today is Monday.
    { label: 'Next week', due: addDays(today, (8 - weekday) % 7 || 7), icon: 'date_range' },
    { label: 'No date', due: null, icon: 'event_busy' },
  ];
}

/** The reminder's time as HH:mm, if the todo has one. */
function reminderTime(raw) {
  const m = /\(@\d{4}-\d{2}-\d{2}[ T](\d{1,2}):(\d{2})\)/.exec(raw);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}

/** Tasks priorities other than none (3). */
const PRIORITY = {
  0: { label: 'Highest', icon: 'keyboard_double_arrow_up' },
  1: { label: 'High', icon: 'keyboard_arrow_up' },
  2: { label: 'Medium', icon: 'drag_handle' },
  4: { label: 'Low', icon: 'keyboard_arrow_down' },
  5: { label: 'Lowest', icon: 'keyboard_double_arrow_down' },
};

function todoRow(t) {
  const done = t.status !== 'open';
  const overdue = !done && t.due && t.due < todoState.today;
  const time = t.remind_at && reminderTime(t.raw) ? new Date(t.remind_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const when = t.due ? `${ic('event')}${esc(dueLabel(t.due))}${time ? ` ${esc(time)}` : ''}` : '';
  return `
<li class="todo${done ? ' done' : ''}" data-key="${esc(t.path)}:${t.line}">
  <m3e-checkbox class="todo-box" ${done ? 'checked' : ''} aria-label="${esc(t.text)}"></m3e-checkbox>
  <div class="todo-main">
    ${done ? `<span class="todo-text">${esc(t.text || '(empty)')}</span>` : `<button type="button" class="todo-text" data-edit title="Edit">${esc(t.text || '(empty)')}</button>`}
    <span class="todo-meta">
      ${PRIORITY[t.priority] ? `<span class="priority p${t.priority}">${ic(PRIORITY[t.priority].icon)}${PRIORITY[t.priority].label}</span>` : ''}
      ${t.start && t.start > todoState.today ? `<span class="starts">${ic('flag')}Starts ${esc(dueLabel(t.start))}</span>` : ''}
      ${t.due ? (done ? `<span class="due">${when}</span>` : `<button type="button" class="due${overdue ? ' overdue' : ''}" data-when title="Reschedule">${when}</button>`) : ''}
      ${t.path === 'Todo.md' ? '' : `<a class="todo-note" href="${noteHash(t.path, t.line)}">${ic('description')}${esc(t.note_title)}</a>`}
    </span>
  </div>
  ${done || t.due === todoState.today ? '' : `<m3e-icon-button class="todo-when" data-when aria-label="Reschedule" title="Reschedule">${ic('edit_calendar')}</m3e-icon-button>`}
</li>`;
}

function renderTodos() {
  const root = $('todos');
  if (!root || root.hidden) return;
  const today = todoState.today;
  // Not started yet (🛫 later): out of the way at the bottom until their start date.
  const later = todoState.open.filter((t) => t.start && t.start > today);
  const open = todoState.open.filter((t) => !later.includes(t));
  const groups = [
    ['Overdue', open.filter((t) => t.due && t.due < today)],
    ['Today', open.filter((t) => t.due === today)],
    ['Upcoming', open.filter((t) => t.due && t.due > today)],
    ['Someday', open.filter((t) => !t.due)],
    ['Starts later', later.sort((a, b) => a.start.localeCompare(b.start))],
  ].filter(([, items]) => items.length);
  $('todo-list').innerHTML = groups.length
    ? groups
        .map(
          ([name, items]) => `<section class="todo-group"><h2 class="day">${name}<span>${items.length}</span>${
            name === 'Overdue' ? '<m3e-button id="todo-overdue-today" variant="text" size="small">Move all to today</m3e-button>' : ''
          }</h2><ul>${items.map(todoRow).join('')}</ul></section>`,
        )
        .join('')
    : `<div class="empty"><m3e-shape name="sunny" class="empty-shape"></m3e-shape><h2 class="empty-title">All clear</h2>
       <p class="muted">Add one above, or write <code>- [ ] thing</code> in any note.</p></div>`;
  $('todo-done-toggle').textContent = todoState.done ? 'Hide done' : 'Show done';
  $('todo-done').innerHTML = todoState.done
    ? todoState.done.length
      ? `<ul>${todoState.done.slice(0, 100).map(todoRow).join('')}</ul>`
      : '<p class="muted">Nothing ticked off yet.</p>'
    : '';
}

function findTodo(key) {
  return [...todoState.open, ...(todoState.done ?? [])].find((t) => `${t.path}:${t.line}` === key);
}

const todoError = (err) => toast(err.status === 409 ? 'That todo changed; reloaded' : err.message);

/** Saves a change to one todo (text, due, time; null clears) and reloads the list. */
async function saveTodo(t, change) {
  if (!Object.keys(change).length) return;
  try {
    await api.editTodo(t, change);
  } catch (err) {
    todoError(err);
  }
  loadTodos();
}

async function editTodoAt(t) {
  const time = reminderTime(t.raw);
  const out = await editTodo({ text: t.text, due: t.due, time, dates: quickDates() });
  if (!out) return;
  if (out.cancel) {
    await saveTodo(t, { status: 'cancelled' });
    return toast('Cancelled');
  }
  const change = {};
  if (out.text !== t.text) change.text = out.text;
  if (out.due !== t.due) change.due = out.due;
  if (out.time !== time) change.time = out.time;
  await saveTodo(t, change);
}

async function rescheduleTodo(t) {
  const items = [
    ...quickDates()
      .filter((d) => d.due !== t.due && (d.due || t.due))
      .map((d) => ({
        id: d.due ?? 'none',
        label: d.label,
        detail: d.due ? shortDate(d.due) : '',
        icon: d.icon,
      })),
    { id: 'pick', label: 'Pick a date…', icon: 'edit_calendar' },
  ];
  const id = await pickFromList({ title: 'Reschedule', items });
  if (!id) return;
  if (id === 'pick') return editTodoAt(t);
  await saveTodo(t, { due: id === 'none' ? null : id });
}

function wireTodos() {
  $('todos').addEventListener('change', async (e) => {
    if (!e.target.classList?.contains('todo-box')) return;
    const li = e.target.closest('.todo');
    const t = findTodo(li.dataset.key);
    if (!t) return;
    const done = e.target.checked;
    li.classList.toggle('done', done);
    li.classList.toggle('leaving', done && !todoState.done);
    try {
      const out = await api.toggleTodo(t, done);
      if (done) {
        buzz('confirm');
        // A recurring todo's next copy goes in above it; Undo takes that back out too.
        const next = out.next && /📅️?\s*(\d{4}-\d{2}-\d{2})/u.exec(out.next)?.[1];
        toast(next ? `Done. Next: ${shortDate(next)}` : 'Done', {
          action: 'Undo',
          onAction: async () => {
            await api.toggleTodo({ path: t.path, line: out.line, raw: out.raw }, false, out.next).catch(todoError);
            loadTodos();
          },
        });
      }
    } catch (err) {
      e.target.checked = !done;
      todoError(err);
    }
    // Let the tick show before the row moves.
    setTimeout(loadTodos, 350);
  });
  $('todos').addEventListener('click', async (e) => {
    if (e.target.closest('#todo-overdue-today')) {
      const overdue = todoState.open.filter((t) => t.due && t.due < todoState.today && !(t.start > todoState.today));
      // One at a time: several can be in the same note, and each save needs the note's latest hash.
      for (const t of overdue) await api.editTodo(t, { due: todoState.today }).catch(todoError);
      toast(`Moved ${overdue.length} to today`);
      return loadTodos();
    }
    const li = e.target.closest('.todo');
    const t = li && findTodo(li.dataset.key);
    if (!t || t.status !== 'open') return;
    if (e.target.closest('[data-edit]')) editTodoAt(t);
    else if (e.target.closest('[data-when]')) rescheduleTodo(t);
  });
  // `.unset` lets the CSS hide the native "mm/dd/yyyy" until a picker is focused or has a value. On phones the
  // pickers are opened from buttons in the text field, and what they hold is shown as chips (always visible).
  const addDay = (day) => new Date(new Date(`${day}T12:00`).getTime() + 864e5).toLocaleDateString('sv');
  const syncPickers = () => {
    const today = todoState.today || new Date().toLocaleDateString('sv');
    const date = $('todo-date').value;
    const time = $('todo-time').value;
    for (const id of ['todo-date', 'todo-time']) $(id).classList.toggle('unset', !$(id).value);
    const chip = (id, icon, label) => `<button type="button" class="todo-chip" data-clear="${id}">${ic(icon)}${esc(label)}${ic('close')}</button>`;
    $('todo-chips').innerHTML =
      (date ? chip('todo-date', 'calendar_today', date === today ? 'Today' : date === addDay(today) ? 'Tomorrow' : new Date(`${date}T00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })) : '') +
      (time ? chip('todo-time', 'schedule', new Date(`2000-01-01T${time}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })) : '');
    $('todo-chips').hidden = !date && !time;
  };
  // A reminder time alone means "today at that time", or tomorrow if it has already passed. The date field is filled in
  // so the form shows what will happen; `autoDate` remembers it wasn't the user's choice, to take it back with the time.
  let autoDate = false;
  const timeChanged = () => {
    const time = $('todo-time').value;
    if (time && !$('todo-date').value) {
      const now = new Date();
      const today = todoState.today || now.toLocaleDateString('sv');
      const passed = time <= now.toTimeString().slice(0, 5);
      $('todo-date').value = passed ? addDay(today) : today;
      autoDate = true;
    } else if (!time && autoDate) {
      $('todo-date').value = '';
      autoDate = false;
    }
    syncPickers();
  };
  // Nothing to add yet: show it as disabled rather than as an enabled button that silently does nothing.
  const syncAdd = () => ($('todo-add').disabled = !$('todo-text').value.trim());
  syncAdd();
  $('todo-form').addEventListener('input', (e) => {
    if (e.target.id === 'todo-date') autoDate = false;
    syncPickers();
    syncAdd();
  });
  $('todo-form').addEventListener('change', (e) => (e.target.id === 'todo-time' ? timeChanged() : syncPickers()));
  $('todo-form').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-pick]');
    if (pick) return $(pick.dataset.pick).showPicker?.();
    const clear = e.target.closest('[data-clear]');
    if (clear) {
      $(clear.dataset.clear).value = '';
      autoDate = false;
      if (clear.dataset.clear === 'todo-time') $('todo-date').value = '';
      syncPickers();
    }
  });
  $('todo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('todo-text').value.trim();
    if (!text) return;
    const due = $('todo-date').value || undefined;
    const time = $('todo-time').value || undefined;
    try {
      const added = await addTodo({ text, due, time, natural: true });
      if (added.queued || (added.due && !due)) toast(addedMessage(added));
      $('todo-text').value = '';
      $('todo-date').value = $('todo-time').value = '';
      autoDate = false;
      syncPickers();
      syncAdd();
      loadTodos();
    } catch (err) {
      toast(err.message);
    }
  });
  $('todo-done-toggle').addEventListener('click', async () => {
    todoState.done = todoState.done ? null : [];
    if (todoState.done) await loadTodos();
    else renderTodos();
  });
}

/** Buttons plugins add next to "Take a note" (e.g. Today's note). */
function renderGridActions() {
  const box = $('take-plugins');
  box.innerHTML = registry.gridActions
    .map((a, i) => `<m3e-icon-button data-plugin-action="${i}" aria-label="${esc(a.label)}" title="${esc(a.label)}">${ic(a.icon || 'extension')}</m3e-icon-button>`)
    .join('');
}

function wireGridActions() {
  renderGridActions();
  onRegistryChange(renderGridActions);
  $('take-plugins').addEventListener('click', async (e) => {
    const action = registry.gridActions[e.target.closest('[data-plugin-action]')?.dataset.pluginAction];
    if (!action) return;
    try {
      await action.run({ openNote: (path) => openFromApp(noteHash(path)), toast });
    } catch (err) {
      toast(`${action.label}: ${err.message}`);
    }
  });
}

export function wireNotes() {
  document.addEventListener('sink:outbox', replayLater);
  wireGrid();
  wireGridActions();
  wireScreen();
  wireTodos();
  wireTrash();
}

export const notesRendered = () => renderGrid();
export const todosRendered = () => renderTodos();
