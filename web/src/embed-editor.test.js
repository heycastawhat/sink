import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { EditorState, Facet } from '@codemirror/state';
import * as Y from 'yjs';

const liveModule = await import('./live.js?android-test');
const livePlugin = Facet.define({ combine: (plugins) => plugins[0] });
let useLive = false;

let plugins;
let sequence = 0;
let sink;
let rootStyles;
let type;
let change;
let created;
const create = (options) => {
  created = options;
  if (useLive) {
    const view = {
      state: EditorState.create({ doc: options.doc, extensions: options.extensions }),
      dispatch(spec) {
        const previous = this.state.facet(livePlugin);
        const tr = this.state.update(spec);
        this.state = tr.state;
        const next = this.state.facet(livePlugin);
        if (previous !== next) {
          plugin?.destroy();
          plugin = next?.create(this);
        } else plugin?.update({ transactions: [tr], docChanged: tr.docChanged, selectionSet: tr.selection != null });
      },
    };
    let plugin = view.state.facet(livePlugin)?.create(view);
    const getText = () => view.state.doc.toString();
    type = (insert) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } });
    return { view, getText, setText: type, destroy: () => plugin?.destroy() };
  }
  const asEditorText = (text) => options.doc == null ? text : EditorState.create({ doc: text }).doc.toString();
  let text = asEditorText(options.doc ?? options.text);
  type = (value) => {
    text = asEditorText(value);
    options.onChange?.(text);
  };
  // The live extension's last maker is its plugin, inside the page's compartment.
  const session = options.extensions?.at(-1)?.inner?.findLast?.((part) => part.create)?.create({
    state: EditorState.create({ doc: text, extensions: options.extensions }),
  });
  return { getText: () => text, setText: type, destroy() { session?.destroy(); } };
};
mock.module('./board.js', () => ({ createBoard: create }));
const pluginApi = await import('./plugin-api.js');
mock.module('./plugin-api.js', () => ({ ...pluginApi, loadPlugins: () => plugins() }));
mock.module('./plugins/index.js', () => ({ bundledPlugins: {} }));
mock.module('./backlinks.js', () => ({ backlinksHtml() {}, mentionsHtml() {}, onLinkMention() {} }));

beforeEach(async () => {
  mock.module('./editor.js', () => ({ createEditor: create }));
  useLive = false;
  plugins = async () => {};
  rootStyles = new Map();
  const element = { addEventListener() {}, style: { setProperty: (key, value) => rootStyles.set(key, value) }, classList: { add() {} } };
  globalThis.document = { getElementById: () => element, documentElement: { dataset: {}, style: element.style }, body: element };
  globalThis.window = Object.assign(new EventTarget(), {
    innerHeight: 800,
    SinkBridge: { ready() {}, changed: (text) => change?.(text) },
  });
  change = null;
  await import(`./embed-editor.js?test=${++sequence}`);
  sink = window.sink;
});

afterEach(() => {
  if (useLive) sink.retireLive();
});

test('image height follows the measured viewport, ignoring transient zero-height resizes', () => {
  const cap = '--editor-image-max-height';
  expect(rootStyles.get(cap)).toBe('560px');

  window.innerHeight = 0;
  window.dispatchEvent(new Event('resize'));
  expect(rootStyles.get(cap)).toBe('560px');

  window.innerHeight = 400;
  window.dispatchEvent(new Event('resize'));
  expect(rootStyles.get(cap)).toBe('280px');
});

const original = '---\ncolor: green\n---\nRemember to walk today.\n';
const pinned = '---\ncolor: green\npinned: true\n---\nRemember to walk today.\n';
const blue = '---\ncolor: blue\n---\nRemember to walk today.\n';

test('the Android live state names the current room after a move', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const states = [];
  window.SinkBridge.liveOpen = () => {};
  window.SinkBridge.liveClose = () => {};
  window.SinkBridge.live = (raw) => states.push(JSON.parse(raw));
  try {
    await sink.load({ text: original, path: 'Before.md', live: { saved: original, hash: 'old' } });
    sink.live.text(JSON.stringify({ t: 'saved', hash: 'old', dirty: false }));
    expect(states.at(-1).path).toBe('Before.md');

    sink.live.text(JSON.stringify({ t: 'moved', path: 'Folder/After.md' }));
    sink.live.text(JSON.stringify({ t: 'saved', hash: 'new', dirty: false }));
    expect(states.at(-1)).toMatchObject({ path: 'Folder/After.md', hash: 'new' });
  } finally {
    sink.retireLive();
    globalThis.location = previousLocation;
  }
});

async function delayed(updates) {
  let finish;
  plugins = () => new Promise((resolve) => (finish = resolve));
  const loading = sink.load({ text: original });
  expect(sink.textOrNull()).toBeNull();
  for (const text of updates) sink.setText(text);
  finish();
  await loading;
  return sink.textOrNull();
}

test('pin changed while plugins load is the text the editor starts with', async () => {
  expect(await delayed([pinned])).toBe(pinned);
});

test('colour changed while plugins load survives initialization', async () => {
  expect(await delayed([blue])).toBe(blue);
});

test('the latest replacement wins, including an intentionally empty note', async () => {
  expect(await delayed([pinned, blue, ''])).toBe('');
});

test('a replacement received before load is not overwritten by its payload', async () => {
  sink.setText(blue);
  await sink.load({ text: original });
  expect(sink.getText()).toBe(blue);
});

test('a ready editor still accepts replacements and the next load has its own text', async () => {
  await sink.load({ text: original });
  sink.setText(pinned);
  expect(sink.textOrNull()).toBe(pinned);
  await sink.load({ text: blue });
  expect(sink.textOrNull()).toBe(blue);
});

test('a board awaiting its lazy import keeps replacement frontmatter too', async () => {
  const loading = sink.load({ text: original, board: true });
  sink.setText(pinned);
  await loading;
  expect(sink.textOrNull()).toBe(pinned);
});

test('a failed initialization does not consume the pending replacement', async () => {
  plugins = async () => { throw new Error('initialization failed'); };
  const loading = sink.load({ text: original });
  sink.setText(blue);
  await expect(loading).rejects.toThrow('initialization failed');
  plugins = async () => {};
  await sink.load({ text: original });
  expect(sink.textOrNull()).toBe(blue);
});

test('back without edits reads the original CRLF bytes, but a real edit is returned', async () => {
  const crlf = original.replaceAll('\n', '\r\n');
  await sink.load({ text: crlf });
  expect(sink.textOrNull({ flush: false })).toBe(crlf);
  expect(sink.textOrNull()).toBe(crlf);
  type(original + 'Another line.\n');
  expect(sink.textOrNull()).toBe(original + 'Another line.\n');
});

test('replacing an open note with CRLF text does not report a line-ending-only edit', async () => {
  await sink.load({ text: original });
  const crlf = pinned.replaceAll('\n', '\r\n');
  const sent = new Promise((resolve) => { change = resolve; });
  sink.setText(crlf);
  expect(await sent).toBe(crlf);
  expect(sink.textOrNull()).toBe(crlf);
});

test('reading without flushing leaves the pending change notification scheduled', async () => {
  expect(sink.textOrNull({ flush: false })).toBeNull();
  await sink.load({ text: original });
  const changed = new Promise((resolve) => { change = resolve; });
  type(pinned);
  expect(sink.textOrNull({ flush: false })).toBe(pinned);
  expect(await changed).toBe(pinned);
});

test('an image pasted into the page goes to the app to upload, and its embed comes back', async () => {
  const sent = [];
  window.SinkBridge.uploadImage = (...args) => sent.push(args);
  await sink.load({ text: original });
  const bytes = new Uint8Array([137, 80, 78, 71, 0, 255]);
  const upload = created.uploadFile(new File([bytes], 'image.png', { type: 'image/png' }));
  await new Promise((resolve) => setTimeout(resolve));
  const [[id, name, mime, base64]] = sent;
  expect([name, mime]).toEqual(['image.png', 'image/png']);
  expect(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))).toEqual(bytes);
  sink.uploaded(id, '![[image.png]]');
  expect(await upload).toBe('![[image.png]]');
});

test('a failed upload rejects with the app\u2019s reason', async () => {
  const sent = [];
  window.SinkBridge.uploadImage = (...args) => sent.push(args);
  await sink.load({ text: original });
  const upload = created.uploadFile(new File([new Uint8Array([1])], '', { type: '' }));
  await new Promise((resolve) => setTimeout(resolve));
  expect(sent[0].slice(1, 3)).toEqual(['image', 'image/png']);
  sink.uploaded(sent[0][0], null, 'Upload failed');
  await expect(upload).rejects.toThrow('Upload failed');
});

test('an app that cannot upload gets no uploader, so a pasted image is left to the browser', async () => {
  await sink.load({ text: original });
  expect(created.uploadFile).toBeUndefined();
});

const path = 'Scratch note.md';
const args = { path, saved: original, hash: 'before-trash' };
async function openLive() {
  useLive = true;
  mock.module('./live.js', () => ({
    ...liveModule,
    liveSession(options) {
      const session = liveModule.liveSession(options);
      session.extension.push(livePlugin.of(session.extension.at(-1)));
      return session;
    },
  }));
  globalThis.location = { href: 'https://sink.editor/editor.html' };
  globalThis.WebSocket = { OPEN: 1 };
  const states = [];
  const urls = [];
  const frames = [];
  Object.assign(window.SinkBridge, {
    live: (raw) => states.push(JSON.parse(raw)),
    liveOpen: (url) => urls.push(url),
    liveClose() {},
    liveSend() {},
    liveSendBinary: (b64) => frames.push(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))),
  });
  await sink.load({ path, text: original, live: args });
  const room = new Y.Doc({ guid: 'original-note' });
  room.getText('t').insert(0, original);
  const hello = (guid, hash = args.hash) => {
    sink.live.opened();
    sink.live.text(JSON.stringify({ t: 'hello', guid, hash, dirty: false, editor: true }));
  };
  const receive = (tag, payload) => sink.live.binary(btoa(String.fromCharCode(tag, ...payload)));
  hello(room.guid);
  receive(1, Y.encodeStateAsUpdate(room));
  expect(states.at(-1)).toMatchObject({ bound: true, status: 'Saved' });
  return { room, hello, receive, states, urls, frames };
}

test('an open Android editor is deleted while in Trash and rejoins the same live document after restore', async () => {
  const { room, hello, receive, states, urls, frames } = await openLive();
  sink.live.text('{"t":"gone"}');
  expect(states.at(-1)).toMatchObject({ gone: true, canResume: true, status: 'Deleted elsewhere' });
  sink.retireLive();
  expect(sink.getText()).toBe(original);
  sink.resumeLive(args);
  await Promise.resolve();
  expect(urls).toEqual(Array(2).fill('/api/live?path=Scratch%20note.md'));
  const restored = original + 'Changed before rejoining\n';
  room.getText('t').insert(original.length, 'Changed before rejoining\n');
  hello(room.guid, 'restored');
  receive(1, Y.encodeStateAsUpdate(room));
  expect(states.at(-1)).toMatchObject({ gone: false, bound: true, status: 'Saved', hash: 'restored', saved: restored });

  const vector = Y.encodeStateVector(room);
  room.getText('t').insert(restored.length, 'From the web\n');
  receive(2, Y.encodeStateAsUpdate(room, vector));
  expect(sink.getText()).toBe(restored + 'From the web\n');
  type(sink.getText() + 'From Android\n');
  Y.applyUpdate(room, frames.at(-1).subarray(1));
  expect(room.getText('t').toString()).toBe(restored + 'From the web\nFrom Android\n');
});

test('the Android editor does not sync with a replacement, or probe after typing has already resumed', async () => {
  const { hello, states, urls, frames } = await openLive();
  sink.live.text('{"t":"gone"}');
  sink.retireLive();
  sink.resumeLive(args);
  await Promise.resolve();
  const sent = frames.length;
  hello('replacement-note');
  expect(states.at(-1)).toMatchObject({ gone: true, status: 'Deleted elsewhere' });
  expect(frames).toHaveLength(sent);
  sink.retireLive();
  type(original + 'New typing');
  sink.resumeLive(args);
  expect(states.at(-1).gone).toBe(true);
  expect(sink.getText()).toBe(original + 'New typing');
  expect(urls).toHaveLength(2);
});

test('retiring a live note hands over the update its offline edits were made in', async () => {
  const { room } = await openLive();
  sink.live.closed();
  type(original + 'Typed offline');
  sink.retireLive();
  const { text, live } = sink.retiredEdit();
  expect(live.guid).toBe(room.guid);
  Y.applyUpdate(room, Uint8Array.from(atob(live.update), (c) => c.charCodeAt(0)));
  expect(text).toBe(original + 'Typed offline');
  expect(room.getText('t').toString()).toBe(text);
});

test('a deferred live session waits for startLive before opening its socket', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const opened = [];
  window.SinkBridge.liveOpen = (url) => opened.push(url);
  window.SinkBridge.liveClose = () => {};
  try {
    await sink.load({ text: original, path: 'Note.md', live: { saved: original, hash: 'h1', start: false } });
    await Promise.resolve();
    expect(opened).toEqual([]);

    sink.setText(pinned);
    sink.startLive({ saved: pinned, hash: 'h2' });
    await Promise.resolve();
    expect(opened).toEqual(['/api/live?path=Note.md']);
  } finally {
    sink.retireLive();
    globalThis.location = previousLocation;
  }
});

test('startLive arriving while plugins load connects once the editor mounts', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const opened = [];
  window.SinkBridge.liveOpen = (url) => opened.push(url);
  window.SinkBridge.liveClose = () => {};
  try {
    let finish;
    plugins = () => new Promise((resolve) => (finish = resolve));
    const loading = sink.load({ text: original, path: 'Note.md', live: { saved: original, hash: 'h1', start: false } });
    sink.setText(pinned);
    sink.startLive({ saved: pinned, hash: 'h2' });
    finish();
    await loading;
    await Promise.resolve();
    expect(sink.textOrNull()).toBe(pinned);
    expect(opened).toEqual(['/api/live?path=Note.md']);
  } finally {
    sink.retireLive();
    globalThis.location = previousLocation;
  }
});

test('retireLive while plugins load prevents a deferred live session from connecting', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const opened = [];
  window.SinkBridge.liveOpen = (url) => opened.push(url);
  window.SinkBridge.liveClose = () => {};
  try {
    let finish;
    plugins = () => new Promise((resolve) => (finish = resolve));
    const loading = sink.load({ text: original, path: 'Note.md', live: { saved: original, hash: 'h1', start: false } });
    sink.retireLive();
    finish();
    await loading;
    await Promise.resolve();
    expect(opened).toEqual([]);
  } finally {
    globalThis.location = previousLocation;
  }
});

test('startLive refuses to overwrite text typed after the native snapshot', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const opened = [];
  window.SinkBridge.liveOpen = (url) => opened.push(url);
  window.SinkBridge.liveClose = () => {};
  try {
    await sink.load({ text: original, path: 'Note.md', live: { saved: original, hash: 'h1', start: false } });
    sink.setText(`${original}typed\n`);

    const applied = sink.startLive({
      saved: 'server newer\n',
      hash: 'h2',
      expected: original,
      replace: 'server newer\n',
    });

    expect(applied).toBe(false);
    expect(sink.textOrNull({ flush: false })).toBe(`${original}typed\n`);
    expect(opened).toEqual([]);
  } finally {
    globalThis.location = previousLocation;
  }
});

test('startLive atomically replaces untouched cached text and connects live', async () => {
  const previousLocation = globalThis.location;
  globalThis.location = new URL('https://appassets.androidplatform.net/editor.html');
  const opened = [];
  window.SinkBridge.liveOpen = (url) => opened.push(url);
  window.SinkBridge.liveClose = () => {};
  try {
    await sink.load({ text: original, path: 'Note.md', live: { saved: original, hash: 'h1', start: false } });

    const applied = sink.startLive({
      saved: 'server newer\n',
      hash: 'h2',
      expected: original,
      replace: 'server newer\n',
    });

    expect(applied).toBe(true);
    expect(sink.textOrNull({ flush: false })).toBe('server newer\n');
    expect(opened).toEqual(['/api/live?path=Note.md']);
  } finally {
    globalThis.location = previousLocation;
  }
});
