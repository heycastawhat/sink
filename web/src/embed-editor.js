// The note editor on its own, for the Android app's WebView. The app owns loading, saving and the network;
// this page only edits text and talks through `window.SinkBridge` (a JavascriptInterface):
//   SinkBridge.ready()                      page loaded, send a note
//   SinkBridge.changed(text)                text edited (debounced)
//   SinkBridge.openLink(target)             [[wikilink]] or url tapped
//   SinkBridge.linkMention(src, hash, start, text)   "Link" pressed on an unlinked mention; reply with sink.backlinks/mentions again
//   SinkBridge.pickImage()                  user wants to attach an image; reply with sink.insert(text)
//   SinkBridge.uploadImage(id, name, mime, base64)   an image pasted or dropped into the text; reply with sink.uploaded(id, embed, error)
//   SinkBridge.pickTemplate()               /template: user wants a template; reply with sink.template(text or null)
//   SinkBridge.haptic(kind)                 tick, confirm, reject or toggle (haptics.js; the WebView can't vibrate)
//   SinkBridge.embed(target)                ![[Note]] needs that note; reply with sink.embed(target, note or null)
//   SinkBridge.live(state)                  live editing's state, JSON: { status, kind, bound, pending, unavailable,
//                                           path, hash, saved }: while `bound`, edits sync live and the app doesn't save them;
//                                           `saved` is the text the server has written (when nothing is pending)
//   SinkBridge.liveOpen(path)  liveSend(text)  liveSendBinary(base64)  liveClose()
//                                           the live socket, which the app opens to the server with its token; it
//                                           answers with sink.live.opened(), .text(t), .binary(base64), .closed(status)
//   SinkBridge.liveFlushed(state)           sink.liveFlush()'s answer, the same JSON as live(state)
// The app drives it with:
//   sink.load({ text, path, dark, colors, links, line, plugins, board, live })   colors: { '--md-sys-color-primary': '#...', ... }
//     live: { saved, hash, start }: edit live (live.js); `saved` and `hash` are the file as the app last had it.
//       `start: false` mounts the plugin without connecting until `sink.startLive({ saved, hash })`.
//     board: the text is an Excalidraw board (.excalidraw.md); it opens in Excalidraw instead of the text editor.
//     plugins: GET /api/plugins' list. Built-in ones are bundled here (so they work offline); others load from
//     https://sink.server/plugins/<id>/…, which the app fetches from the server with its token.
//   sink.uploaded(id, embed, error)   uploadImage's answer: the embed text to insert, or why it failed
//   sink.setText(text)  sink.insert(text)  sink.getText()  sink.textOrNull()  sink.focus()
//   sink.format(kind)   the bar above the keyboard: heading, h1, h2, h3, task, bullet, numbered, quote, bold, italic, strike,
//                       code, link, indent, outdent, undo, redo, find (see editor.js format)
//   sink.embed(target, note)   a note for ![[target]]: { path, title, content } as GET /api/notes/file gives it, or null
//   sink.backlinks(items)   GET /api/notes/backlinks' items, shown under the note; tapping one calls openLink(path)
//   sink.mentions(items)   GET /api/notes/mentions' items: unlinked mentions, a collapsed section after the backlinks
//   sink.inset(px)      how much of the page's bottom the app's floating toolbar covers; the cursor stays above it
//   sink.keepVersion()  live: the next write keeps what it replaces as a version (restoring an old one)
//   sink.startLive({ saved, hash })  connect a deferred live session once the server's copy has arrived
//   sink.liveFlush()    leaving or pausing: send what's typed and have the server write it; answers with liveFlushed
//   sink.retireLive()   stop live editing here (the app saves the text itself from now on)
// Images (`![[x.png]]`) load from https://sink.attachment/<name>, which the app serves with its token.

import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { backlinksHtml, mentionsHtml, onLinkMention } from './backlinks.js';
import { createEditor } from './editor.js';
import { liveSession } from './live.js';
import { loadPlugins } from './plugin-api.js';
import { bundledPlugins } from './plugins/index.js';
import { decodeLink } from './util.js';
import { deferredEditorText } from './deferred-editor-text.js';

const bridge = window.SinkBridge ?? {
  ready() {},
  changed() {},
  openLink() {},
  linkMention() {},
  pickImage() {},
};

// /template's answer from the app: the filled-in text, or null if the picker was closed.
let templateReply = null;
const pickTemplate = () =>
  new Promise((resolve) => {
    templateReply?.(null);
    templateReply = resolve;
    bridge.pickTemplate();
  });

// Pasted images waiting on the app's upload, by id.
const uploads = new Map();
let uploadId = 0;
const uploadFile = async (file) => {
  // Chunked: spreading a whole photo into fromCharCode overflows the stack.
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const id = ++uploadId;
  return new Promise((resolve, reject) => {
    uploads.set(id, { resolve, reject });
    // The clipboard names its images "image.png"; the server de-duplicates names, so that's fine.
    bridge.uploadImage(id, file.name || 'image', file.type || 'image/png', btoa(binary));
  });
};

// ![[Note]]s waiting on the app, by target.
const embeds = new Map();
const loadEmbed = (target) =>
  new Promise((resolve) => {
    embeds.set(target, [...(embeds.get(target) ?? []), resolve]);
    bridge.embed(target);
  });

let editor = null;
let session = null;
let livePath = null;
let liveSocket = null;
const liveExtension = new Compartment();
let retiredLive = null;
let pendingLive = null;
let liveRetired = false;
const loadingText = deferredEditorText();
let links = [];
let timer = null;
let inset = 0;

const attachment = (ref) => `https://sink.attachment/${ref.split('/').map(encodeURIComponent).join('/')}`;

window.sink = {
  async load({ text = '', path = null, dark = false, colors = {}, links: targets = [], line = null, plugins = [], board = false, live = null } = {}) {
    if (board) return loadBoard(text, dark, colors);
    pendingLive = null;
    liveRetired = false;
    await loadPlugins(
      {
        list: async () => plugins,
        url: (path) => `https://sink.server${path}`,
        fetch: (path, init) => fetch(`https://sink.server${path}`, init),
        dark: () => dark,
      },
      bundledPlugins,
    );
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    for (const [k, v] of Object.entries(colors)) document.documentElement.style.setProperty(k, v);
    links = targets;
    editor?.destroy();
    session?.destroy();
    retiredLive = null;
    liveGone = false;
    deletedGuid = null;
    const liveOpts = liveRetired ? null : (pendingLive ? { ...pendingLive, start: true } : live);
    pendingLive = null;
    session = liveOpts && path && bridge.liveOpen ? startLive(path, liveOpts) : null;
    let sourceText = loadingText.take(text);
    let editorText;
    // Android compares the bridge text to the saved file. Don't report CodeMirror's LF normalization as an edit.
    const preserveUnchangedText = (value) => value === editorText ? sourceText : value;
    const markdown = createEditor({
      parent: document.getElementById('editor'),
      doc: sourceText,
      extensions: [liveExtension.of(session?.extension ?? [])],
      onChange: (t) => {
        clearTimeout(timer);
        timer = setTimeout(() => bridge.changed(preserveUnchangedText(t)), 250);
      },
      onOpenLink: (target, { path } = {}) => {
        // [[#Heading]]: further up or down this note, not one the app would make.
        if (target.startsWith('#')) {
          const heading = target.split('#').pop().trim().toLowerCase();
          const at = markdown.getText().split('\n').findIndex((l) => /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(l)?.[1].toLowerCase() === heading);
          if (at >= 0) markdown.goToLine(at);
          return;
        }
        // The app has no way to open one from here, and would make a note of that name.
        if (/\.pdf(#|$)/i.test(target)) return;
        const known = links.some((l) => `${l.detail ? `${l.detail}/` : ''}${l.label}.md` === path);
        bridge.openLink(known ? path : target);
      },
      // Only when the app can take them (an older app can't, and a pasted image then goes the browser's way).
      uploadFile: bridge.uploadImage ? uploadFile : undefined,
      onError: (err) => bridge.haptic?.('reject'),
      resolveEmbed: attachment,
      resolveImage: (src) => (/^(https?:|data:)/i.test(src) ? src : attachment(decodeLink(src).replace(/^(\.\.\/)+/, ''))),
      // An older app can't fetch them: embeds show just the note's name.
      loadEmbed: bridge.embed ? loadEmbed : undefined,
      path,
      linkTargets: () => links,
      bottomMargin: () => inset,
      // Only when the app can pick one (an older app has no pickTemplate, so the command stays hidden).
      pickTemplate: bridge.pickTemplate ? pickTemplate : undefined,
    });
    editorText = markdown.getText();
    editor = {
      ...markdown,
      getText: () => preserveUnchangedText(markdown.getText()),
      setText(text) {
        markdown.setText(text);
        sourceText = text;
        editorText = markdown.getText();
      },
    };
    if (line != null) editor.goToLine(line);
    else if (!text.trim()) editor.focus(true);
  },
  setText(text) {
    // Live, only what differs: replacing the whole text would wipe out what others type meanwhile.
    if (session?.bound) {
      const view = editor.view;
      const old = view.state.doc.toString();
      let start = 0;
      while (start < old.length && start < text.length && old[start] === text[start]) start++;
      let endOld = old.length;
      let endNew = text.length;
      while (endOld > start && endNew > start && old[endOld - 1] === text[endNew - 1]) endOld--, endNew--;
      if (start < endOld || start < endNew) view.dispatch({ changes: { from: start, to: endOld, insert: text.slice(start, endNew) } });
      return;
    }
    loadingText.replace(editor, text);
  },
  setTextIfUnchanged(expected, text) {
    if (editor && editor.getText() !== expected) return false;
    loadingText.replace(editor, text);
    return true;
  },
  insert(text) {
    if (!editor) return;
    editor.insertEmbed(text);
    editor.view.focus();
  },
  /** Flushes the pending change now (the app calls this before leaving the screen). */
  getText() {
    clearTimeout(timer);
    return editor?.getText() ?? '';
  },
  /** Like getText, but null while the note is still loading (getText's '' would read as the note emptied). */
  textOrNull({ flush = true } = {}) {
    return editor ? (flush ? window.sink.getText() : editor.getText()) : null;
  },
  focus() {
    editor?.focus(true);
  },
  format(kind) {
    editor?.format(kind);
  },
  pickImage() {
    bridge.pickImage();
  },
  uploaded(id, embed, error) {
    const wait = uploads.get(id);
    uploads.delete(id);
    if (embed) wait?.resolve(embed);
    else wait?.reject(new Error(error || 'it could not be uploaded'));
  },
  template(text) {
    templateReply?.(text);
    templateReply = null;
  },
  inset(px) {
    inset = px;
    // The toolbar comes back as the keyboard goes down, over where the cursor may be: bring it back into sight once
    // the page has its new height.
    const view = editor?.view;
    if (!view?.hasFocus) return;
    requestAnimationFrame(() => view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: 'nearest' }) }));
  },
  liveFlush() {
    if (!session) return bridge.liveFlushed?.(JSON.stringify(liveState()));
    clearTimeout(timer);
    session.flush(2000).then(() => bridge.liveFlushed(JSON.stringify(liveState())));
  },
  keepVersion() {
    session?.keepVersion();
  },
  startLive({ saved, hash, expected, replace } = {}) {
    if (liveRetired) return false;
    if (replace != null) {
      if (editor && editor.getText() !== expected) {
        this.retireLive();
        return false;
      }
      loadingText.replace(editor, replace);
    }
    if (session) session.start({ text: saved, hash });
    else pendingLive = { saved, hash };
    return true;
  },
  retireLive() {
    const snapshot = session?.snapshot();
    if (snapshot) retiredLive = { guid: snapshot.guid, update: base64(snapshot.state) };
    liveRetired = true;
    pendingLive = null;
    session?.destroy();
    session = null;
    editor?.view?.dispatch({ effects: liveExtension.reconfigure([]) });
  },
  resumeLive({ path, saved, hash }) {
    // The app's last changed notification can lag behind the text on screen.
    if (session || !deletedGuid || editor?.getText() !== saved) return report();
    liveGone = liveRetired = false;
    session = startLive(path, { saved, hash, expectedGuid: deletedGuid });
    editor.view.dispatch({ effects: liveExtension.reconfigure(session.extension) });
  },
  retiredEdit() {
    return { text: window.sink.textOrNull(), live: retiredLive };
  },
  // The app's live socket, coming back in.
  live: {
    opened() {
      if (liveSocket) liveSocket.readyState = 1;
    },
    text(data) {
      liveSocket?.onmessage?.({ data });
    },
    binary(base64) {
      liveSocket?.onmessage?.({ data: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer });
    },
    closed(status) {
      const socket = liveSocket;
      if (!socket) return;
      liveSocket = null;
      socket.readyState = 3;
      // 0: the connection failed (retried); the page can't ask the server itself (its fetches stay in the app).
      socket.status = status ?? 0;
      socket.onclose?.();
    },
  },
  embed(target, note) {
    for (const resolve of embeds.get(target) ?? []) resolve(note);
    embeds.delete(target);
  },
  backlinks(items = []) {
    linked = items;
    drawLinks();
  },
  mentions(items = []) {
    unlinked = items;
    drawLinks();
  },
};

/** Live editing for the note (live.js), over a socket the app keeps to the server. */
function startLive(path, { saved, hash, expectedGuid, start = true }) {
  livePath = path;
  return liveSession({
    base: { text: saved, hash },
    expectedGuid,
    start,
    url: () => `/api/live?path=${encodeURIComponent(livePath)}`,
    // Renamed or moved (here or elsewhere): reconnect to it where it is now.
    onMoved: (to) => (livePath = to),
    socket(url) {
      liveSocket?.close();
      const socket = {
        readyState: 0,
        send(data) {
          if (typeof data === 'string') return bridge.liveSend(data);
          bridge.liveSendBinary(base64(data));
        },
        close() {
          if (liveSocket !== socket) return;
          liveSocket = null;
          socket.readyState = 3;
          bridge.liveClose();
        },
      };
      liveSocket = socket;
      const { pathname, search } = new URL(url);
      bridge.liveOpen(pathname + search);
      return socket;
    },
    onStatus: report,
    onSaved: () => report(),
    onUnavailable: () => report(),
    onGone: () => {
      liveGone = true;
      deletedGuid = session?.guid ?? expectedGuid ?? null;
      report('Deleted elsewhere', 'error');
    },
  });
}

function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

let lastStatus = { text: '', kind: '' };
let liveGone = false;
let deletedGuid = null;
function liveState() {
  const pending = !session || session.pending();
  return {
    status: lastStatus.text,
    kind: lastStatus.kind,
    bound: !!session?.bound,
    connected: !!session?.connected,
    pending,
    gone: liveGone,
    canResume: !!deletedGuid,
    unavailable: !session || session.unavailable,
    path: session ? livePath : null,
    hash: session?.hash ?? null,
    saved: !pending && session?.bound && editor ? editor.getText() : null,
  };
}
function report(text = lastStatus.text, kind = '') {
  if (session?.bound) deletedGuid = null;
  lastStatus = { text, kind };
  bridge.live?.(JSON.stringify(liveState()));
}

let linked = [];
let unlinked = [];
function drawLinks() {
  const box = document.getElementById('links');
  const href = () => '#';
  box.innerHTML = (linked.length ? backlinksHtml(linked, { href }) : '') + mentionsHtml(unlinked, { href, open: box.querySelector('.unlinked')?.open });
  box.hidden = !box.innerHTML;
}

// Excalidraw and React only download (here: load from the APK) when a board opens. Its fonts are bundled too, bar
// the large CJK one, which falls back to the system's.
async function loadBoard(text, dark, colors) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  for (const [k, v] of Object.entries(colors)) document.documentElement.style.setProperty(k, v);
  document.body.classList.add('board');
  window.EXCALIDRAW_ASSET_PATH = '/excalidraw/';
  const { createBoard } = await import('./board.js');
  editor?.destroy();
  editor = createBoard({
    parent: document.getElementById('editor'),
    text: loadingText.take(text),
    dark,
    attachmentUrl: attachment,
    // Boards only change on a stroke's end, and serializing the scene isn't free: send it a little less often.
    onChange: () => {
      clearTimeout(timer);
      timer = setTimeout(() => bridge.changed(editor.getText()), 500);
    },
  });
}

onLinkMention(document.getElementById('links'), (m) => bridge.linkMention(m.src, m.hash, m.start, m.text));
document.getElementById('links').addEventListener('click', (e) => {
  const a = e.target.closest('[data-path]');
  if (!a) return;
  e.preventDefault();
  bridge.openLink(a.dataset.path);
});

// Android WebView can resolve vh to zero even when the window has a height.
function sizeImages() {
  const height = window.innerHeight;
  if (height > 0) document.documentElement.style.setProperty('--editor-image-max-height', `${height * 0.7}px`);
}

window.addEventListener('resize', sizeImages);
sizeImages();

bridge.ready();
