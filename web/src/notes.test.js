import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { history, undo } from '@codemirror/commands';
import { EditorState, Facet, Transaction } from '@codemirror/state';
import * as Y from 'yjs';

globalThis.window ??= new EventTarget();

const realLiveSession = (await import('./live.js?notes-test')).liveSession;
let useLive;
let livePlugin;
let liveView;
const liveExtension = Facet.define({ combine: (extensions) => extensions[0] });

let editor;
let editorOptions;
let highlights;
const create = (options) => {
  editorOptions = options;
  let text = EditorState.create({ doc: options.doc }).doc.toString();
  if (useLive) {
    liveView = {
      state: EditorState.create({ doc: text, extensions: [history(), options.extensions] }),
      dispatch(spec) {
        const previous = this.state.facet(liveExtension);
        const transaction = spec instanceof Transaction ? spec : this.state.update(spec);
        this.state = transaction.state;
        const next = this.state.facet(liveExtension);
        if (next !== previous) {
          livePlugin.destroy();
          livePlugin = next.create(this);
        } else livePlugin.update({ transactions: [transaction], docChanged: transaction.docChanged, selectionSet: transaction.selection != null });
        if (transaction.docChanged) options.onChange?.(this.state.doc.toString());
      },
    };
    liveView.dispatch = liveView.dispatch.bind(liveView);
    livePlugin = liveView.state.facet(liveExtension).create(liveView);
  }
  editor = {
    view: liveView,
    getText: () => useLive ? liveView.state.doc.toString() : text,
    setText(value) {
      if (useLive) return liveView.dispatch({ changes: { from: 0, to: liveView.state.doc.length, insert: value } });
      text = EditorState.create({ doc: value }).doc.toString();
      options.onChange?.(value);
    },
    focus() {},
    setHighlight: (words) => highlights.push(words),
    destroy() { if (useLive) livePlugin.destroy(); },
  };
  return editor;
};
// Most tests cover fallback saving; live tests drive the real session with a headless CodeMirror view.
const mockLive = () => ({
  liveSession: (options) => {
    if (!useLive) return { extension: [], started: false, unavailable: false, start() {}, destroy() {} };
    const session = realLiveSession({
      ...options,
      onStatus(text, kind) {
        statuses.push(text);
        options.onStatus(text, kind);
      },
    });
    session.extension.push(liveExtension.of(session.extension.at(-1)));
    return session;
  },
  sendDraftDoc: async () => false,
  renderPeople() {},
});

let notes;
let current;
let copies;
let failCopy;
let messages;
let storage;
const nativeFetch = globalThis.fetch;
let socket;
let nextSocket;
let room;
let firstCreate;
let statuses;
let stream;
const path = 'N23 Journal.md';
const original = '# N23 Journal\n\nOriginal body';
const pinned = '---\npinned: true\n---\n' + original;
const latest = pinned + '\nLATESTFROMANDROID';

beforeEach(async () => {
  highlights = [];
  mock.module('./editor.js', () => ({ createEditor: create }));
  mock.module('./live.js', mockLive);
  useLive = false;
  firstCreate = false;
  statuses = [];
  liveView = null;
  socket = room = null;
  nextSocket = null;
  storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.sessionStorage = globalThis.localStorage;
  globalThis.history = { replaceState(_state, _title, hash) { location.hash = hash; } };
  const elements = new Map();
  const documentEvents = new EventTarget();
  const element = () => {
    const attrs = {};
    return {
      hidden: false,
      className: '',
      innerHTML: '',
      attrs,
      dataset: {},
      classList: { add() {}, remove() {}, contains: () => false },
      setAttribute(name, value) { attrs[name] = value; },
      querySelector: () => element(),
      querySelectorAll: () => [],
    };
  };
  globalThis.document = {
    hidden: false,
    getElementById(id) {
      if (id === 'notes') return null;
      if (!elements.has(id)) elements.set(id, element());
      if (id === 'todos') elements.get(id).hidden = true;
      return elements.get(id);
    },
    body: element(),
    querySelectorAll: () => [],
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    dispatchEvent: documentEvents.dispatchEvent.bind(documentEvents),
  };
  globalThis.EventSource = class extends EventTarget {
    constructor() {
      super();
      stream = this;
    }
  };
  globalThis.ResizeObserver = globalThis.IntersectionObserver = class { disconnect() {} };
  globalThis.matchMedia = () => ({ matches: true });
  globalThis.location = { hash: '#/n/N23%20Journal.md', href: 'http://localhost/' };
  current = { path, content: original, hash: 'original', mtime: Date.now() };
  copies = [];
  failCopy = false;
  messages = [];
  const { api } = await import('./api.js');
  api.note = async () => ({ ...current });
  api.saveNote = async (_path, content) => (current = { ...current, content, hash: 'written' });
  api.notes = async () => ({ notes: [current, ...copies], folders: [] });
  api.todoCount = async () => ({ overdue: 0, today: 0 });
  api.backlinks = api.mentions = async () => ({ items: [] });
  api.noteMeta = async () => {
    current = { ...current, content: pinned, hash: 'pinned', pinned: true };
    return current;
  };
  const { setHaptics } = await import('./haptics.js');
  setHaptics(false);
  api.createNote = async (input) => {
    if (failCopy) throw new Error('offline');
    if (firstCreate) {
      firstCreate = false;
      current = { ...current, content: input.content };
      return current;
    }
    const copy = { ...input, path: input.title + '.md', hash: 'copy' };
    copies.push(copy);
    return copy;
  };
  notes = await import(`./notes.js?test=${Math.random()}`);
  notes.initNotes({ toast: (message) => messages.push(message) });
});

afterEach(async () => {
  await notes.closeNote();
  globalThis.fetch = nativeFetch;
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
// The server end of the live socket: a Yjs document made from the note when the socket opens (`hello`).
class FakeSocket {
  static OPEN = 1;
  constructor() {
    this.readyState = 0;
    socket = this;
    nextSocket?.();
  }
  send(data) {
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.t === 'save') toClient({ t: 'saved', hash: current.hash, dirty: false });
      return;
    }
    const payload = data.subarray(1);
    if (data[0] === 0) toClient(frame(1, Y.encodeStateAsUpdate(room, payload)));
    else {
      Y.applyUpdate(room, payload, 'client');
      toClient({ t: 'ack' });
    }
  }
  close() {
    this.readyState = 3;
  }
}
const frame = (type, payload) => new Uint8Array([type, ...payload]);
// Delivered in order, after whatever is running now (as a socket would).
function toClient(msg) {
  const target = socket;
  const data = msg instanceof Uint8Array ? msg.slice().buffer : JSON.stringify(msg);
  queueMicrotask(() => target.readyState === 1 && target.onmessage({ data }));
}
function liveStream() {
  globalThis.WebSocket = FakeSocket;
}
function hello({ guid, reuseRoom = false } = {}) {
  if (!reuseRoom) {
    room = new Y.Doc({ guid });
    room.getText('t').insert(0, current.content.replace(/\r\n?/g, '\n'));
    room.on('update', (update, origin) => origin !== 'client' && toClient(frame(2, update)));
  }
  socket.readyState = 1;
  toClient({ t: 'hello', guid: room.guid, hash: current.hash, dirty: false, editor: true });
  toClient(frame(0, Y.encodeStateVector(room)));
}
/** Someone else's edit, through the server. */
function remoteInsert(at, text) {
  room.getText('t').insert(at, text);
  toClient({ t: 'dirty' });
}

const noteCreated = () => stream.dispatchEvent(new MessageEvent('change', { data: JSON.stringify({ type: 'note.created', path }) }));
async function disconnectLive() {
  useLive = true;
  liveStream();
  await notes.openNote(path);
  hello();
  await tick();
  socket.close();
  socket.onclose();
}

async function reconnectLive() {
  await new Promise(resolve => { nextSocket = resolve; });
  nextSocket = null;
  hello({ reuseRoom: true });
  await tick();
}

for (const otherEdit of ['', ' (keep this edit)']) {
  test('offline undo preserves a collaborator replacement' + (otherEdit ? ' alongside another local edit' : ''), async () => {
    await disconnectLive();
    const from = original.indexOf('Original');
    liveView.dispatch({ changes: { from, to: from + 'Original'.length } });
    expect(undo(liveView)).toBe(true);
    if (otherEdit) liveView.dispatch({ changes: { from: from + 'Original'.length, insert: otherEdit } });

    room.transact(() => {
      room.getText('t').insert(from, 'Collaborator');
      room.getText('t').delete(from + 'Collaborator'.length, 'Original'.length);
    });
    current = { ...current, hash: 'collaborator', content: original.replace('Original', 'Collaborator') };
    await reconnectLive();
    const expected = current.content.replace('Collaborator', 'Collaborator' + otherEdit);
    expect(room.getText('t').toString()).toBe(expected);
    expect(notes.openNoteInfo().text).toBe(expected);
    expect(copies).toHaveLength(0);
  });
}

test('offline deletion keeps its position when a collaborator edits an identical line', async () => {
  const line = 'Same line\n';
  const from = original.length + 1;
  current.content = original + '\n' + line + line + 'End';
  await disconnectLive();
  const second = from + line.length;
  liveView.dispatch({ changes: { from, to: second } });
  room.transact(() => {
    room.getText('t').delete(second, line.length);
    room.getText('t').insert(second, 'Edited second line\n');
  });
  await reconnectLive();
  const expected = original + '\nEdited second line\nEnd';
  expect(room.getText('t').toString()).toBe(expected);
  expect(notes.openNoteInfo().text).toBe(expected);
});

for (const before of [true, false]) {
  test('offline text inserted ' + (before ? 'before' : 'after') + ' a deletion stays on that side of a concurrent insertion', async () => {
    await disconnectLive();
    const from = original.indexOf('Original');
    const to = from + 'Original'.length;
    const local = before ? 'Prefix ' : ' Suffix';
    liveView.dispatch({ changes: { from: before ? from : to, insert: local } });
    const shift = before ? local.length : 0;
    liveView.dispatch({ changes: { from: from + shift, to: to + shift } });
    room.getText('t').insert(from + 4, 'Collaborator');
    await reconnectLive();
    const replacement = before ? local + 'Collaborator' : 'Collaborator' + local;
    const expected = original.replace('Original', replacement);
    expect(room.getText('t').toString()).toBe(expected);
    expect(notes.openNoteInfo().text).toBe(expected);
  });
}

test('offline replacement of an emoji preserves the whole surrogate pair', async () => {
  const from = original.length;
  current.content = original + '🙂';
  await disconnectLive();
  liveView.dispatch({ changes: { from: from + 1, to: from + 2, insert: '🙃'[1] } });
  await reconnectLive();
  expect(room.getText('t').toString()).toBe(original + '🙃');
  expect(notes.openNoteInfo().text).toBe(original + '🙃');
});

test('connected live updates and saved notifications still replace the note without making a draft', async () => {
  useLive = true;
  liveStream();
  await notes.openNote(path);
  hello();
  await tick();
  const addition = '\nCo-edited';
  remoteInsert(original.length, addition);
  await tick();
  expect(notes.openNoteInfo().text).toBe(original + addition);
  expect(statuses.at(-1)).toBe('Saving…');
  toClient({ t: 'saved', hash: 'co-edited', dirty: false });
  await tick();
  expect(statuses.at(-1)).toBe('Saved');
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

for (const changed of [false, true]) {
  test(`the same open editor rejoins live editing after a restore ${changed ? 'with changes' : 'with the same hash'}`, async () => {
    useLive = true;
    liveStream();
    const { api, ApiError } = await import('./api.js');
    const reads = api.note;
    const writes = [];
    api.saveNote = async (...args) => { writes.push(args); return { hash: current.hash }; };
    notes.listenForChanges();
    await notes.openNote(path);
    hello();
    await tick();
    const existingEditor = editor;
    const oldSocket = socket;
    const guid = room.guid;
    const status = document.getElementById('note-status');
    api.note = async () => { throw new ApiError(404); };
    toClient({ t: 'gone' });
    await tick();
    expect(status.textContent).toBe('Deleted elsewhere');
    expect(oldSocket.readyState).toBe(3);
    const otherTabDraft = JSON.stringify({ base: current.hash, text: original + '\nDraft from another tab' });
    storage.set('sink:unsaved:' + path, otherTabDraft);

    // Restoring with the original tab hidden still has to refresh when the user returns.
    document.hidden = !changed;
    if (changed) current = { ...current, content: latest, hash: 'restored' };
    api.note = reads;
    noteCreated();
    if (document.hidden) {
      document.hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await tick();
    expect(editor).toBe(existingEditor);
    expect(socket).not.toBe(oldSocket);
    expect(notes.openNoteInfo().text).toBe(original);
    hello({ guid });
    await tick();
    expect(status.textContent).toBe('Saved');
    expect(notes.openNoteInfo().text).toBe(current.content);
    expect(storage.get('sink:unsaved:' + path)).toBe(otherTabDraft);
    remoteInsert(current.content.length, '\nLive after restore');
    await tick();
    expect(notes.openNoteInfo().text).toBe(current.content + '\nLive after restore');
    expect(writes).toEqual([]);
    expect(copies).toEqual([]);
  });
}

test('a replacement at the same path cannot take over the deleted editor', async () => {
  useLive = true;
  liveStream();
  const { api, ApiError } = await import('./api.js');
  const reads = api.note;
  notes.listenForChanges();
  await notes.openNote(path);
  hello();
  await tick();
  api.note = async () => { throw new ApiError(404); };
  toClient({ t: 'gone' });
  await tick();

  // Same content and hash, but the server's Yjs document is an unrelated note.
  api.note = reads;
  noteCreated();
  await tick();
  hello();
  await tick();
  expect(socket.readyState).toBe(3);
  expect(document.getElementById('note-status').textContent).toBe('Deleted elsewhere');
  expect(notes.openNoteInfo().text).toBe(original);
  expect(room.getText('t').toString()).toBe(current.content);
  const mine = original + '\nKept in a copy, not saved to the replacement';
  editor.setText(mine);
  expect(await notes.saveForReload()).toBe(true);
  expect(copies.map((copy) => copy.content)).toEqual([mine]);
  expect(current.content).toBe(original);
});

test('typing while a restore check is in flight still uses the conflict-copy fallback', async () => {
  useLive = true;
  liveStream();
  const { api, ApiError } = await import('./api.js');
  notes.listenForChanges();
  await notes.openNote(path);
  hello();
  await tick();
  const oldSocket = socket;
  api.note = async () => { throw new ApiError(404); };
  toClient({ t: 'gone' });
  await tick();

  current = { ...current, content: latest, hash: 'restored' };
  let restored;
  api.note = () => new Promise((resolve) => { restored = resolve; });
  noteCreated();
  const mine = original + '\nUnsaved local edit';
  editor.setText(mine);
  restored({ ...current });
  await tick();
  expect(socket).toBe(oldSocket);
  expect(notes.openNoteInfo().text).toBe(mine);

  expect(await notes.saveForReload()).toBe(true);
  expect(copies.map((copy) => copy.content)).toEqual([mine]);
  expect(notes.openNoteInfo().path).toBe(copies[0].path);
  expect(current.content).toBe(latest);
});

test('a live pin from another device is the starting state for the next toggle', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  const writes = [];
  api.noteMeta = async (name, changes) => {
    writes.push([name, changes]);
    return (current = { ...current, pinned: changes.pinned, content: original, hash: 'unpinned' });
  };
  notes.setDraftOwner('scratch');
  await notes.openNote(path);
  hello();
  await tick();
  const frontmatter = "\uFEFF---\npinned: false\npinned: 'YES'\n---  \n";
  current = { ...current, pinned: true, content: frontmatter + original, hash: 'remote-pin' };
  remoteInsert(0, frontmatter);
  toClient({ t: 'saved', hash: current.hash, dirty: false });
  await tick();
  expect(notes.openNoteInfo().pinned).toBe(true);
  await notes.toggleOpenPin();
  expect(writes).toEqual([[path, { pinned: false, expected_subject: 'scratch' }]]);
});

test('a newly saved plain live note leaves no draft when Android later saves offline edits', async () => {
  useLive = true;
  firstCreate = true;
  liveStream();
  await notes.openDraft();
  editor.setText(original);
  await notes.saveForReload();
  hello();
  await tick();
  expect(statuses.at(-1)).toBe('Saved');
  await notes.closeNote();
  current = { ...current, content: original + '\nLATESTFROMANDROID', hash: 'android' };
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(current.content);
  expect(copies).toHaveLength(0);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('offline reopen keeps the last live save and its unsaved draft through Back until reconnect', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  await notes.openNote(path);
  hello();
  await tick();
  const added = '\nSaved while live';
  remoteInsert(original.length, added);
  await tick();
  current = { ...current, content: original + added, hash: 'live-save' };
  toClient({ t: 'saved', hash: current.hash, dirty: false });
  await tick();
  api.note = async () => { throw new TypeError('Failed to fetch'); };
  socket.close();
  socket.onclose();
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(current.content);

  const mine = current.content + '\nTyped offline';
  editor.setText(mine);
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(mine);
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(mine);
  expect(JSON.parse(storage.get('sink:unsaved:' + path))).toMatchObject({ base: current.hash, text: mine });

  hello();
  await tick();
  expect(room.getText('t').toString()).toBe(mine);
  toClient({ t: 'saved', hash: 'after-reconnect', dirty: false });
  await tick();
  expect(copies).toHaveLength(0);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('offline reopen keeps pin and colour saved while live', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  await notes.openNote(path);
  hello();
  await tick();
  api.noteMeta = async (_path, changes) => {
    current = { ...current, ...changes, hash: changes.pinned ? 'pin' : 'teal' };
    current.content = '---\npinned: true\n' + (current.color ? 'color: teal\n' : '') + '---\n' + original;
    const text = room.getText('t');
    room.transact(() => {
      text.delete(0, text.length);
      text.insert(0, current.content);
    });
    toClient({ t: 'saved', hash: current.hash, dirty: false });
    return current;
  };
  await notes.setOpenMeta({ pinned: true });
  await notes.setOpenMeta({ color: 'teal' });
  expect(notes.openNoteInfo()).toMatchObject({ pinned: true, color: 'teal', text: current.content });
  expect(statuses.at(-1)).toBe('Saved');

  api.note = async () => { throw new TypeError('Failed to fetch'); };
  socket.close();
  socket.onclose();
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo()).toMatchObject({ pinned: true, color: 'teal', text: current.content });
});

test('replaying a body draft made before the first live sync keeps a saved pin', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  await notes.openNote(path);
  await notes.setOpenMeta({ pinned: true });
  liveView.dispatch({ changes: { from: liveView.state.doc.length, insert: '\nTyped before first sync' } });
  const expected = current.content + '\nTyped before first sync';

  api.note = async () => { throw new TypeError('Failed to fetch'); };
  socket.close();
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo()).toMatchObject({ pinned: true, text: expected });
  hello();
  await tick();
  expect(room.getText('t').toString()).toBe(expected);
  expect(notes.openNoteInfo()).toMatchObject({ pinned: true, text: expected });
  expect(copies).toHaveLength(0);
});

test('offline reopen keeps a live body draft when a pin saves after the socket drops', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  await notes.openNote(path);
  hello();
  await tick();
  const accepted = '\nAccepted before disconnect';
  liveView.dispatch({ changes: { from: original.length, insert: accepted } });
  await tick();
  expect(room.getText('t').toString()).toBe(original + accepted);
  socket.close();
  socket.onclose();
  const draft = '\nOffline live draft';
  liveView.dispatch({ changes: { from: liveView.state.doc.length, insert: draft } });
  api.noteMeta = async () => {
    current = { ...current, content: pinned + accepted, hash: 'pinned', pinned: true };
    return current;
  };
  await notes.setOpenMeta({ pinned: true });
  room.getText('t').insert(0, pinned.slice(0, -original.length));

  api.note = async () => { throw new TypeError('Failed to fetch'); };
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().pinned).toBe(true);
  expect(notes.openNoteInfo().text).toContain(draft);
  const more = '\nTyped after reopening';
  liveView.dispatch({ changes: { from: liveView.state.doc.length, insert: more } });
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toContain(draft + more);
  hello({ reuseRoom: true });
  await tick();
  const expected = pinned + accepted + draft + more;
  expect(room.getText('t').toString()).toBe(expected);
  expect(notes.openNoteInfo().text).toBe(expected);
  expect(copies).toHaveLength(0);
});

test('a note deleted on the server does not reopen from a previously saved revision', async () => {
  const { api, ApiError } = await import('./api.js');
  await notes.openNote(path);
  await notes.closeNote();
  api.note = async () => { throw new ApiError(404); };
  await notes.openNote(path);
  expect(notes.openNoteInfo().open).toBe(false);
  expect(messages.at(-1)).toBe('That note is gone');
});

test('reopening a draft offline does not replay a live edit the server already saved', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  await notes.openNote(path);
  hello();
  await tick();
  liveView.dispatch({ changes: { from: original.length, insert: '\nAlready accepted' } });
  socket.close();
  socket.onclose();
  const accepted = original + '\nAlready accepted';
  expect(room.getText('t').toString()).toBe(accepted);
  current = { ...current, hash: 'accepted', content: accepted };
  api.note = async () => { throw new TypeError('Failed to fetch'); };
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(accepted);
  const suffix = '\nAdded after reopen';
  liveView.dispatch({ changes: { from: accepted.length, insert: suffix } });
  hello({ reuseRoom: true });
  await tick();
  expect(room.getText('t').toString()).toBe(accepted + suffix);
  expect(copies).toHaveLength(0);
});

test('cached text matching a revert from a newer revision does not erase the draft', async () => {
  useLive = true;
  liveStream();
  const { api } = await import('./api.js');
  const fetchNote = api.note;
  await notes.openNote(path);
  await notes.closeNote();

  current = { ...current, hash: 'newer', content: original + '\nNewer server text' };
  const key = 'sink:unsaved:' + path;
  const draft = JSON.stringify({ base: current.hash, text: original });
  storage.set(key, draft);
  api.note = async () => { throw new TypeError('Failed to fetch'); };
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(original);
  expect(storage.get(key)).toBe(draft);
  hello();
  await tick();
  expect(notes.openNoteInfo().text).toBe(current.content);
  expect(storage.get(key)).toBe(draft);

  api.note = fetchNote;
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(original);
  hello({ reuseRoom: true });
  await tick();
  expect(room.getText('t').toString()).toBe(original);
  expect(copies).toHaveLength(0);
});

test('a note moved online reopens offline at its new path without refetching first', async () => {
  const { api } = await import('./api.js');
  const moved = 'Archive/' + path;
  api.moveNote = async (from, to) => {
    expect(from).toBe(path);
    expect(to).toBe(moved);
    current = { ...current, path: to };
    return { path: to };
  };
  await notes.openNote(path);
  await notes.moveOpenNote('Archive');
  await notes.closeNote();
  api.note = async () => { throw new TypeError('Failed to fetch'); };
  await notes.openNote(moved);
  expect(notes.openNoteInfo()).toMatchObject({ open: true, path: moved, text: original });
  await notes.closeNote();
  await notes.openNote(path);
  expect(notes.openNoteInfo().open).toBe(false);
});

test('leaving a newly saved live note before the first connection keeps no saved draft', async () => {
  useLive = true;
  firstCreate = true;
  liveStream();
  await notes.openDraft();
  editor.setText(original);
  await notes.saveForReload();
  await notes.closeNote();
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  await notes.openNote(path);
  hello();
  await tick();
  expect(copies).toHaveLength(0);
  expect(notes.openNoteInfo().text).toBe(current.content);
});

test('a remote edit before the first live hello leaves the already saved creation text alone', async () => {
  useLive = true;
  firstCreate = true;
  liveStream();
  await notes.openDraft();
  editor.setText(original);
  await notes.saveForReload();
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  hello();
  await tick();
  expect(copies).toHaveLength(0);
  expect(notes.openNoteInfo().text).toBe(current.content);
});

test('a genuine local edit before the first connection is merged with a remote edit', async () => {
  useLive = true;
  liveStream();
  await notes.openNote(path);
  const mine = original + '\nLocal';
  editor.setText(mine);
  expect(JSON.parse(storage.get('sink:unsaved:' + path)).text).toBe(mine);
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  hello();
  await tick();
  expect(copies).toHaveLength(0);
  expect(notes.openNoteInfo().text).toBe(original + '\nLocal\nAndroid');
  expect(room.getText('t').toString()).toBe(original + '\nLocal\nAndroid');
});

test('typing during the first REST save remains an unsaved live draft', async () => {
  useLive = true;
  firstCreate = true;
  liveStream();
  await notes.openDraft();
  editor.setText(original);
  const saving = notes.saveForReload();
  const mine = original + '\nTyped during save';
  editor.setText(mine);
  await saving;
  expect(JSON.parse(storage.get('sink:unsaved:' + path)).text).toBe(mine);
  expect(current.content).toBe(original);
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  hello();
  await tick();
  expect(room.getText('t').toString()).toBe(mine + '\nAndroid');
  expect(copies).toHaveLength(0);
});

test('a clean first hello clears an offline draft that the server already saved', async () => {
  useLive = true;
  liveStream();
  const mine = original + '\nLocal';
  storage.set('sink:unsaved:' + path, JSON.stringify({ base: current.hash, text: mine }));
  await notes.openNote(path);
  current = { ...current, content: mine, hash: 'saved-offline' };
  hello();
  await tick();
  expect(statuses.at(-1)).toBe('Saved');
  expect(room.getText('t').toString()).toBe(mine);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('a clean live hello and later saved event retain a failed conflict copy for retry', async () => {
  useLive = true;
  liveStream();
  const stash = JSON.stringify({ base: 'original', text: original + '\nUnsaved offline edit' });
  storage.set('sink:unsaved:' + path, stash);
  current = { ...current, content: latest, hash: 'android' };
  failCopy = true;
  await notes.openNote(path);
  expect(storage.get('sink:unsaved:' + path)).toBe(stash);
  hello();
  await tick();
  expect(notes.openNoteInfo().text).toBe(latest);
  expect(storage.get('sink:unsaved:' + path)).toBe(stash);
  toClient({ t: 'saved', hash: current.hash, dirty: false });
  await tick();
  expect(storage.get('sink:unsaved:' + path)).toBe(stash);
  await notes.closeNote();
  failCopy = false;
  await notes.openNote(path);
  expect(copies).toHaveLength(1);
  expect(copies[0].content).toBe(JSON.parse(stash).text);
});

test('saving typing over a live note keeps a failed conflict copy for retry', async () => {
  useLive = true;
  liveStream();
  const stash = JSON.stringify({ base: 'original', text: original + '\nUnsaved offline edit' });
  storage.set('sink:unsaved:' + path, stash);
  current = { ...current, content: latest, hash: 'android' };
  failCopy = true;
  await notes.openNote(path);
  hello();
  await tick();
  editor.setText(latest + '\nTyped live');
  await tick();
  expect(room.getText('t').toString()).toBe(latest + '\nTyped live');
  expect(await notes.saveForReload()).toBe(true);
  expect(storage.get('sink:unsaved:' + path)).toBe(stash);
});

test('a stash written over a failed conflict copy is cleared once live editing saves it', async () => {
  useLive = true;
  liveStream();
  storage.set('sink:unsaved:' + path, JSON.stringify({ base: 'original', text: original + '\nUnsaved offline edit' }));
  current = { ...current, content: latest, hash: 'android' };
  failCopy = true;
  await notes.openNote(path);
  hello();
  await tick();
  // What typing offline here stashes in its place.
  storage.set('sink:unsaved:' + path, JSON.stringify({ base: 'android', text: latest + '\nOffline here' }));
  toClient({ t: 'saved', hash: 'merged', dirty: false });
  await tick();
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('an untouched CRLF note closed before hello leaves no draft or later conflict copy', async () => {
  useLive = true;
  liveStream();
  current = { ...current, content: original.replace(/\n/g, '\r\n') };
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(original);
  await notes.closeNote();
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  await notes.openNote(path);
  expect(copies).toHaveLength(0);
});

test('an untouched CRLF note takes a remote change made before hello as it is', async () => {
  useLive = true;
  liveStream();
  current = { ...current, content: original.replace(/\n/g, '\r\n') };
  await notes.openNote(path);
  current = { ...current, content: original + '\nAndroid', hash: 'android' };
  hello();
  await tick();
  expect(room.getText('t').toString()).toBe(current.content);
  expect(copies).toHaveLength(0);
  expect(notes.openNoteInfo().text).toBe(current.content);
});

test('fallback saving also treats an untouched CRLF note as clean', async () => {
  current = { ...current, content: original.replace(/\n/g, '\r\n') };
  const writes = [];
  const { api } = await import('./api.js');
  api.saveNote = async (_path, text) => {
    writes.push(text);
    return { hash: 'written' };
  };
  await notes.openNote(path);
  await notes.closeNote();
  expect(writes).toEqual([]);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('a saved LF stash equal to a CRLF server note is not a conflict', async () => {
  useLive = true;
  liveStream();
  current = { ...current, content: original.replace(/\n/g, '\r\n'), hash: 'crlf' };
  storage.set('sink:unsaved:' + path, JSON.stringify({ base: 'original', text: original }));
  await notes.openNote(path);
  expect(copies).toHaveLength(0);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('pin then leave and reopen after an Android edit does not resurrect a saved body', async () => {
  await notes.openNote(path);
  await notes.setOpenMeta({ pinned: true });
  await notes.closeNote();
  current = { ...current, content: latest, hash: 'android' };
  await notes.openNote(path);
  expect(notes.openNoteInfo().text).toBe(latest);
  expect(copies).toHaveLength(0);
  expect(messages).toEqual([]);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('replays queued pin and colour for the signed-in account when the stream reconnects', async () => {
  const { api } = await import('./api.js');
  const writes = [];
  api.noteMeta = async () => { throw new TypeError('Failed to fetch'); };
  notes.setDraftOwner('scratch');
  await notes.openNote(path);
  await notes.setOpenMeta({ pinned: true });
  await notes.setOpenMeta({ color: 'blue' });
  await notes.setOpenMeta({ color: null });
  expect(current.content).toBe(original);
  expect(messages.at(-1)).toContain('will sync');
  await notes.closeNote();

  const ownDraftKey = 'sink:account-unsaved:' + JSON.stringify(['scratch', path]);
  const otherDraftKey = 'sink:account-unsaved:' + JSON.stringify(['another account', path]);
  storage.set(ownDraftKey, JSON.stringify({ base: 'before-server-save', text: original.replaceAll('\n', '\r\n') }));
  storage.set(otherDraftKey, JSON.stringify({ base: 'different-vault', text: 'Other account draft' }));

  const before = { window: globalThis.window, EventSource: globalThis.EventSource };
  const stream = new EventTarget();
  globalThis.window = new EventTarget();
  globalThis.EventSource = class { constructor() { return stream; } };
  api.noteMeta = async (name, changes) => {
    writes.push([name, changes]);
    current = { ...current, ...changes, content: pinned, hash: 'new' };
    return current;
  };
  try {
    notes.setDraftOwner('another account');
    notes.listenForChanges();
    stream.dispatchEvent(new Event('ready'));
    await tick();
    expect(writes).toEqual([]);
    notes.setDraftOwner('scratch');
    // An installed PWA also gets this event when Chrome goes back online.
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(writes).toEqual([[path, { pinned: true, color: null, expected_subject: 'scratch' }]]);
    expect(storage.has('sink:pending-meta:scratch')).toBe(false);
    expect(storage.has(ownDraftKey)).toBe(false);
    expect(storage.has(otherDraftKey)).toBe(true);
    await notes.openNote(path);
    expect(notes.openNoteInfo().pinned).toBe(true);
    expect(notes.openNoteInfo().text).toBe(pinned);
  } finally {
    Object.assign(globalThis, before);
  }
});

test('two offline pin taps toggle the queued value rather than the old server value', async () => {
  const { api } = await import('./api.js');
  api.noteMeta = async () => { throw new TypeError('Failed to fetch'); };
  notes.setDraftOwner('scratch');
  await notes.openNote(path);
  await notes.toggleOpenPin();
  expect(notes.openNoteInfo().pinned).toBe(true);
  await notes.toggleOpenPin();
  expect(notes.openNoteInfo().pinned).toBe(false);
  expect(JSON.parse(storage.get('sink:pending-meta:scratch'))).toEqual([[path, { pinned: false }]]);
});

test('a queued pin waits for a closed note’s offline body draft before changing its hash', async () => {
  const { api } = await import('./api.js');
  const mine = original + '\nOffline body edit';
  let online = false;
  api.saveNote = async (_path, text, hash) => {
    if (!online) throw new TypeError('Failed to fetch');
    expect(hash).toBe('original');
    return (current = { ...current, content: text, hash: 'body' });
  };
  api.noteMeta = async () => {
    if (!online) throw new TypeError('Failed to fetch');
    expect(current.hash).toBe('body');
    return (current = { ...current, pinned: true, content: '---\npinned: true\n---\n' + current.content, hash: 'pin' });
  };
  notes.setDraftOwner('scratch');
  await notes.openNote(path);
  editor.setText(mine);
  await notes.setOpenMeta({ pinned: true });
  await notes.closeNote();

  const before = { window: globalThis.window, EventSource: globalThis.EventSource };
  const stream = new EventTarget();
  globalThis.window = new EventTarget();
  globalThis.EventSource = class { constructor() { return stream; } };
  try {
    online = true;
    notes.listenForChanges();
    stream.dispatchEvent(new Event('ready'));
    await tick();
    expect(current.hash).toBe('original');
    expect(storage.has('sink:pending-meta:scratch')).toBe(true);
    await notes.openNote(path);
    await tick();
    expect(copies).toHaveLength(0);
    expect(current).toMatchObject({ pinned: true, content: '---\npinned: true\n---\n' + mine });
    expect(storage.has('sink:pending-meta:scratch')).toBe(false);
  } finally {
    Object.assign(globalThis, before);
  }
});

test('a genuinely edited stale draft still becomes a conflict copy', async () => {
  const mine = original + '\nUnsaved local edit';
  storage.set('sink:unsaved:' + path, JSON.stringify({ base: 'original', text: mine }));
  current = { ...current, content: latest, hash: 'android' };
  await notes.openNote(path);
  expect(copies).toHaveLength(1);
  expect(copies[0].content).toBe(mine);
  expect(notes.openNoteInfo().text).toBe(latest);
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('a failed conflict copy keeps the genuine draft for retry', async () => {
  const stash = JSON.stringify({ base: 'original', text: original + '\nUnsaved' });
  storage.set('sink:unsaved:' + path, stash);
  current = { ...current, content: latest, hash: 'android' };
  failCopy = true;
  await notes.openNote(path);
  expect(copies).toHaveLength(0);
  expect(notes.openNoteInfo().text).toBe(latest);
  expect(storage.get('sink:unsaved:' + path)).toBe(stash);
});

test('reverting an edit to saved text removes the draft, including an empty note', async () => {
  current = { ...current, content: '' };
  await notes.openNote(path);
  editor.setText('temporary edit');
  expect(storage.has('sink:unsaved:' + path)).toBe(true);
  editor.setText('');
  expect(storage.has('sink:unsaved:' + path)).toBe(false);
});

test('a note opened from a search lights up its words, and the lit words follow the search', async () => {
  const { api } = await import('./api.js');
  api.searchNotes = async () => ({ items: [], files: [] });
  await notes.setQuery('in:Journal #home Compost tea is:todo');
  await notes.openNote(path);
  // The filters aren't words in the note.
  expect(editorOptions.highlight).toEqual(['compost', 'tea']);
  await notes.setQuery('garden');
  expect(highlights).toEqual([['garden']]);
  await notes.setQuery('');
  expect(highlights.at(-1)).toEqual([]);
});

test('a note opened with no search lights up nothing', async () => {
  await notes.openNote(path);
  expect(editorOptions.highlight).toEqual([]);
});

test('remote live frontmatter changes update pin, colour and privacy on the open PWA note', async () => {
  useLive = true;
  liveStream();
  current = { ...current, pinned: false, private: false, color: null };
  await notes.openNote(path);
  hello();
  await tick();
  expect(notes.openNoteInfo().pinned).toBe(false);
  expect(notes.openNoteInfo().color).toBeNull();
  expect(document.getElementById('note-pin').attrs['aria-label']).toBe('Pin');

  const fm = '---\npinned: true\ncolor: green\n---\n';
  remoteInsert(0, fm);
  await tick();
  expect(notes.openNoteInfo().pinned).toBe(true);
  expect(notes.openNoteInfo().color).toBe('green');
  expect(document.getElementById('note-screen').className).toContain('c-green');
  expect(document.getElementById('note-pin').attrs['aria-label']).toBe('Unpin');
  expect(document.getElementById('note-pin').innerHTML).toContain(' filled');

  // Removing frontmatter clears pin and colour live.
  room.getText('t').delete(0, fm.length);
  toClient({ t: 'dirty' });
  await tick();
  expect(notes.openNoteInfo().pinned).toBe(false);
  expect(notes.openNoteInfo().color).toBeNull();
  expect(document.getElementById('note-screen').className).not.toContain('c-green');
  expect(document.getElementById('note-pin').attrs['aria-label']).toBe('Pin');
});

test('remote frontmatter arriving on live hello updates the open PWA note look', async () => {
  useLive = true;
  liveStream();
  current = { ...current, pinned: false, private: false, color: null };
  await notes.openNote(path);
  current = { ...current, content: '---\npinned: "YES"\ncolor: \'Blue\'\n---\n' + original, hash: 'android-meta', pinned: true, color: 'blue' };
  hello();
  await tick();
  expect(notes.openNoteInfo().pinned).toBe(true);
  expect(notes.openNoteInfo().color).toBe('blue');
  expect(document.getElementById('note-screen').className).toContain('c-blue');
  expect(document.getElementById('note-pin').attrs['aria-label']).toBe('Unpin');
});
