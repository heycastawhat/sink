// Only the components the panel uses, as in the web app's main.js.
import '@m3e/web/theme';
import '@m3e/web/button';
import '@m3e/web/icon';
import '@m3e/web/icon-button';
import '@m3e/web/form-field';
import '@m3e/web/search';
import '@m3e/web/snackbar';
import '../../web/src/fonts.css';
import { createEditor } from '../../web/src/editor.js';
import { decodeLink, normalizeLineEndings } from '../../web/src/util.js';
import { demoApi } from './demo.js';
import { grab } from './grab.js';
import { copyOf, drafts, fetchJson, fileName, folderOf, ownerOf, putNote, sendDrafts, titleOf } from './save.js';
import './panel.css';

const $ = (id) => document.getElementById(id);
const SAVE_DELAY = 800;

// demo: the panel talks to demo.js, a stand-in server in the extension, instead of a real one.
let cfg = { server: '', token: '', folder: 'Inbox', demo: false };
let notes = [];
// The note being edited; path is null until a new note has some words.
let note = { path: null, hash: null, saved: '' };
let editor = null;
let timer = null;
let saving = null;
let navigation = 0;

// ---------- server ----------

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error ?? `HTTP ${status}`);
    Object.assign(this, { status, body });
  }
}

async function api(path, { method = 'GET', body } = {}) {
  if (cfg.demo) {
    const data = await demoApi(path, { method, body });
    if (!cfg.demo) throw new ApiError(401, { error: 'Signed out' });
    return data;
  }
  const token = cfg.token;
  const { res, data } = await fetchJson(
    `${cfg.server}/api${path}`,
    {
      method,
      headers: { authorization: `Bearer ${cfg.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    },
    // A clip can be 5 MB on its way up, and one that got through unheard would be made again.
    path === '/clip' ? 180_000 : undefined,
  );
  if (token !== cfg.token) throw new ApiError(401, { error: 'Signed out' });
  if (res.status === 401) {
    await signOut(true);
    throw new ApiError(401, { error: 'Signed out' });
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Signs in in a tab: the server hands a one-time code back to its own /api/auth/extension page, which this watches for
 * (the extension may see that address once it has the server's permission). The code is useless without `verifier`.
 */
async function signIn(origin) {
  // A server from before the extension existed would answer the sign-in with an error page in the tab.
  const probe = await fetch(`${origin}/api/auth/extension`).catch(() => null);
  if (!probe) throw new Error(`Can't reach ${origin}.`);
  if (!probe.ok) throw new Error('This Sink server is too old for the extension. Update it, then sign in again.');
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const tab = await chrome.tabs.create({ url: `${origin}/api/auth/oidc/start?client=extension&challenge=${challenge}` });
  const code = await new Promise((resolve, reject) => {
    const updated = (id, info) => {
      if (id !== tab.id || !info.url) return;
      const url = new URL(info.url);
      if (url.origin !== origin || url.pathname !== '/api/auth/extension') return;
      done();
      chrome.tabs.remove(id);
      resolve(url.searchParams.get('code'));
    };
    const removed = (id) => id === tab.id && (done(), reject(new Error('The sign-in tab was closed.')));
    const done = () => {
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(removed);
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
  });
  const res = await fetch(`${origin}/api/auth/oidc/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, verifier }),
  });
  if (!res.ok) throw new Error("The server didn't accept the sign-in. Try again.");
  const { token } = await res.json();
  const me = await fetch(`${origin}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json()).catch(() => ({}));
  // Unknown, it's nobody's but this sign-in's.
  cfg = { ...cfg, server: origin, token, account: `${origin}\n${me.subject ?? crypto.randomUUID()}` };
  await chrome.storage.local.set({ cfg });
}

async function signOut(expired = false) {
  if (!expired && (!(await flush()) || !(cfg.token || cfg.demo))) return;
  const kept = await drafts(draftOf());
  // Another window may have signed in again since: what's stored is that account's now.
  const ours = !expired || (await chrome.storage.local.get('cfg')).cfg?.token === cfg.token;
  // A revoked token can't save, and a draft still here couldn't be. Offer them for manual recovery without sending them
  // to the next account.
  const lost = [...(ours ? kept.map(([, d]) => d.text) : []), ...(expired && editor && editor.getText() !== note.saved ? [editor.getText()] : [])];
  if (lost.length) {
    $('draft').value = lost.join('\n\n');
    $('recovery').hidden = false;
  }
  ++navigation;
  clearTimeout(timer);
  timer = null;
  editor?.destroy();
  editor = null;
  note = { path: null, hash: null, saved: '' };
  notes = [];
  ++findGen;
  $('find').value = '';
  $('todo').value = '';
  $('results').replaceChildren();
  $('results').hidden = true;
  for (const url of images.values()) url.then((value) => URL.revokeObjectURL(value), () => {});
  images.clear();
  // Revoke the token too, so it doesn't linger in Settings → Devices.
  if (!expired && cfg.token && !cfg.demo) fetch(`${cfg.server}/api/auth/logout`, { method: 'POST', headers: { authorization: `Bearer ${cfg.token}` } }).catch(() => {});
  cfg = { ...cfg, token: '', demo: false };
  show();
  if (!ours) return;
  await chrome.storage.local.set({ cfg, last: null });
  await chrome.storage.local.remove(kept.map(([key]) => key));
}

// ---------- notes ----------

const blank = (text) => !text.replace(/(^|\s)\/[\w-]*$/, '').replace(/^#+[ \t]*$/gm, '').trim();

async function loadNotes() {
  notes = (await api('/notes')).notes ?? [];
}

function mount(text, path) {
  editor?.destroy();
  editor = createEditor({
    parent: $('editor'),
    doc: text,
    path,
    onChange: () => {
      clearTimeout(timer);
      setStatus('Editing…');
      timer = setTimeout(save, SAVE_DELAY);
    },
    onOpenLink: openLink,
    resolveEmbed: (ref) => image(attachmentUrl(ref)),
    resolveImage: (src) => (/^(https?:|data:)/i.test(src) ? src : image(attachmentUrl(decodeLink(src).replace(/^(\.\.\/)+/, '')))),
    linkTargets: () => notes.filter((n) => !/\.excalidraw\.md$/i.test(n.path)).map((n) => ({ label: fileName(n.path), detail: folderOf(n.path) })),
    loadEmbed: async (target) => {
      const hit = findLinked(target);
      return hit ? api(`/notes/file?path=${encodeURIComponent(hit.path)}`).catch(() => null) : null;
    },
    placeholder: 'Write a note…',
  });
  $('note-name').textContent = path ? fileName(path) : 'New note';
}

// An <img> can't send the token, so images are fetched with it and shown from a blob URL. One promise per image: the
// editor redraws an image only when its source changes, and a new promise would count as a change.
const images = new Map();
function image(url) {
  if (!images.has(url)) {
    const loaded = (cfg.demo ? Promise.reject(new Error('no images in the demo')) : fetch(url, { headers: { authorization: `Bearer ${cfg.token}` } }))
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((blob) => URL.createObjectURL(blob));
    // A failure (offline, not uploaded yet) is tried again the next time the image is drawn.
    loaded.catch(() => images.delete(url));
    images.set(url, loaded);
  }
  return images.get(url);
}

const attachmentUrl = (ref) => `${cfg.server}/api/notes/attachment?${ref.includes('/') ? 'path' : 'name'}=${encodeURIComponent(ref)}`;

function findLinked(target) {
  const lower = target.split('#')[0].replace(/\.md$/i, '').trim().toLowerCase();
  return (
    notes.find((n) => n.path.toLowerCase() === `${lower}.md`) ??
    notes.find((n) => fileName(n.path).toLowerCase() === lower.split('/').pop()) ??
    notes.find((n) => n.title?.toLowerCase() === lower)
  );
}

async function openLink(target, { external } = {}) {
  if (external || /^https?:/i.test(target)) return chrome.tabs.create({ url: target });
  const hit = findLinked(target);
  if (hit) return openNote(hit.path);
  toast(`No note called ${target}`);
}

async function openNote(path) {
  const id = ++navigation;
  if (!(await flush()) || id !== navigation) return;
  try {
    const n = await api(`/notes/file?path=${encodeURIComponent(path)}`);
    // A slow read must not replace newer navigation or edits made while it was loading.
    if (id !== navigation || !(await flush()) || id !== navigation) return;
    note = { path: n.path, hash: n.hash, saved: normalizeLineEndings(n.content) };
    mount(n.content, n.path);
    setStatus('');
    await chrome.storage.local.set({ last: n.path });
  } catch (err) {
    toast(err.message);
  }
}

async function newNote() {
  const id = ++navigation;
  if (!(await flush()) || id !== navigation) return;
  note = { path: null, hash: null, saved: '', id: crypto.randomUUID() };
  mount('', null);
  setStatus('');
  await chrome.storage.local.set({ last: null });
  if (id === navigation) editor.focus(true);
}

function save() {
  clearTimeout(timer);
  const run = (saving ?? Promise.resolve()).then(doSave).finally(() => {
    if (saving === run) saving = null;
  });
  return (saving = run);
}

// A failed save schedules a retry. Keep its editor mounted until the retry succeeds.
async function flush() {
  if (timer || saving) await save();
  if (!editor) return true;
  const text = editor.getText();
  if (text === note.saved || (!note.path && blank(text))) return true;
  // The server won't take this note's text (see doSave), and never will: leaving it makes a copy, or there'd be no way out.
  if (!note.refused) return false;
  try {
    const copy = await api('/notes', { method: 'POST', body: copyOf(note, text) });
    toast(`This note is private now. Your version is in "${fileName(copy.path)}".`);
  } catch {
    return false;
  }
  note.saved = text;
  return true;
}

async function doSave() {
  timer = null;
  if (!editor) return;
  const source = editor;
  const text = editor.getText();
  if (text === note.saved) return setStatus(note.path ? 'Saved' : '');
  if (!note.path && blank(text)) return setStatus('');
  setStatus('Saving…');
  try {
    if (!note.path) {
      const created = await api('/notes', { method: 'POST', body: { folder: cfg.folder, title: titleOf(text), content: text, client_id: note.id } });
      if (source !== editor) return;
      // An earlier try had got through: `content` is what it saved, and the rest is still to save.
      note = { path: created.path, hash: created.hash, saved: normalizeLineEndings(created.content ?? text) };
      if (created.content != null && !timer) timer = setTimeout(save, SAVE_DELAY);
      $('note-name').textContent = fileName(created.path);
      notes.push(created);
      await chrome.storage.local.set({ last: created.path });
    } else {
      const saved = await putNote(api, note, text);
      if (source !== editor) return;
      note = { ...note, hash: saved.hash, saved: text, sent: undefined, refused: false };
    }
    if (source !== editor) return;
    setStatus(editor.getText() === note.saved ? 'Saved' : 'Editing…');
  } catch (err) {
    if (source !== editor) return;
    // Marked private (perhaps just now, here), which this token may not touch.
    if (err.status === 404 && note.path) {
      note.refused = true;
      return setStatus("Private: can't save from here", 'error');
    }
    // Keep editing the copy so typing during the request is saved there too.
    if (err.status === 409 && note.path) {
      // If the copy can't be made, fall through and retry: the retry meets the same conflict and tries again.
      const copy = await api('/notes', { method: 'POST', body: copyOf(note, text) }).catch(() => null);
      if (source !== editor) return;
      if (copy) {
        note = { path: copy.path, hash: copy.hash, saved: text };
        notes.push(copy);
        $('note-name').textContent = fileName(copy.path);
        setStatus(editor.getText() === text ? 'Saved' : 'Editing…');
        toast(`This note changed elsewhere. Your version is in "${fileName(copy.path)}".`);
        return chrome.storage.local.set({ last: copy.path });
      }
    }
    setStatus(navigator.onLine ? "Can't save, retrying" : 'Offline, will save', 'error');
    timer = setTimeout(save, 5000);
  }
}

function setStatus(text, kind = '') {
  $('status').textContent = text;
  $('status').dataset.kind = kind;
}

// Inserts markdown at the cursor as its own paragraph.
function insert(text) {
  const view = editor.view;
  const at = view.state.selection.main.head;
  const doc = view.state.doc;
  const before = doc.sliceString(Math.max(0, at - 2), at);
  const lead = at === 0 || before === '\n\n' ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const insert = `${lead}${text}\n`;
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true });
  view.focus();
}

const mdLink = (page) => `[${(page.title || page.url).replace(/([[\]\\])/g, '\\$1')}](${page.url.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;

// ---------- the page ----------

async function currentPage() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const page = tab?.id ? await grab(tab.id) : null;
  if (!page) {
    toast("Sink can't read this page from here. Right-click it and pick Sink's menu, or allow clipping from the panel in Settings (⋮).");
    return null;
  }
  if (!/^https?:/i.test(page.url)) {
    toast('Only web pages can be clipped.');
    return null;
  }
  return page;
}

async function clipPage(page) {
  // The server's limit. The background worker leaves the HTML out when it won't even fit in the browser's storage.
  if (!page.html || page.html.length > 5 * 1024 * 1024) return toast('That page is too big to clip. Try selecting the part you want.');
  toast('Clipping…');
  try {
    const created = await api('/clip', { method: 'POST', body: { url: page.url, html: page.html, folder: cfg.folder } });
    notes.push(created);
    await openNote(created.path);
    toast(`Clipped to ${created.path}`);
  } catch (err) {
    toast(`Couldn't clip that page: ${err.message}`);
  }
}

async function addSelection(page) {
  if (!page.selection) return toast('Select some text on the page first.');
  try {
    const { markdown } = await api('/clip', { method: 'POST', body: { url: page.url, html: page.selection, selection: true } });
    insert(`${markdown}\n\n${mdLink(page)}`);
  } catch (err) {
    toast(err.message);
  }
}

// A right-click or the shortcut, sent over by the background worker.
let ready = false;
let lastJob = 0;
async function runJob(job) {
  // Until a note is open there's nothing to add to; show() picks the job up once there is.
  if (!ready || !job || Date.now() - job.at > 60_000 || !(cfg.token || cfg.demo)) return;
  // Every window has its own panel, and all of them hear about the job.
  if (job.windowId !== undefined && job.windowId !== (await chrome.windows.getCurrent()).id) return;
  if (job.at === lastJob) return;
  lastJob = job.at;
  await chrome.storage.session.remove('job');
  if (job.kind === 'unreadable') return toast("Sink can't read this page (browser pages and the Web Store are off limits).");
  if (job.kind === 'page') return clipPage(job);
  if (job.kind === 'selection') return addSelection(job);
  if (job.kind === 'link') return insert(mdLink(job));
}

// ---------- find ----------

let findGen = 0;
async function find() {
  const q = $('find').value.trim();
  const gen = ++findGen;
  let items;
  if (!q) items = [...notes].sort((a, b) => b.mtime - a.mtime).slice(0, 8);
  else {
    try {
      items = (await api(`/notes?q=${encodeURIComponent(q)}&limit=12`)).items ?? [];
    } catch {
      items = [];
    }
  }
  if (gen !== findGen) return;
  const box = $('results');
  box.replaceChildren(
    ...items.map((n) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'result';
      b.dataset.path = n.path;
      const icon = document.createElement('m3e-icon');
      icon.setAttribute('name', /\.excalidraw\.md$/i.test(n.path) ? 'draw' : 'description');
      const text = document.createElement('span');
      const title = document.createElement('b');
      title.textContent = n.title || fileName(n.path);
      const where = document.createElement('small');
      where.textContent = folderOf(n.path) || 'Notes';
      text.append(title, where);
      b.append(icon, text);
      return b;
    }),
  );
  if (!items.length && q) box.innerHTML = '<div class="empty">No notes found.</div>';
  box.hidden = !q && !items.length;
}

// ---------- ui ----------

// The web app's snackbar, inside <m3e-theme> so it takes the theme's colours.
let bar = null;
function toast(text) {
  bar?.remove();
  bar = Object.assign(document.createElement('m3e-snackbar'), { duration: 4000 });
  bar.append(text);
  bar.addEventListener('toggle', (e) => e.newState === 'closed' && setTimeout(() => e.target.remove(), 300));
  $('theme').append(bar);
  bar.open = true;
}

const draftKey = `draft-${crypto.randomUUID()}`;
const draftOf = () => ownerOf(cfg);

async function show() {
  ready = false;
  const signedIn = !!cfg.token || cfg.demo;
  $('setup').hidden = signedIn;
  $('main').hidden = !signedIn;
  if (!signedIn) {
    $('server').value = cfg.server;
    return $('server').focus();
  }
  $('draft').value = '';
  $('recovery').hidden = true;
  $('signed-in').textContent = cfg.demo ? 'the demo. Its notes stay in this browser.' : cfg.server;
  $('sign-out-label').textContent = cfg.demo ? 'Leave the demo' : 'Sign out';
  $('folder').value = cfg.folder;
  try {
    await loadNotes();
    if (await sendDrafts()) await loadNotes();
  } catch (err) {
    if (err.status === 401) return;
    toast(`Can't reach ${cfg.server}: ${err.message}`);
  }
  const { last } = await chrome.storage.local.get('last');
  const [[key, draft] = []] = await drafts(draftOf());
  if (draft) {
    await chrome.storage.local.remove(key);
    ({ path: note.path, hash: note.hash, saved: note.saved, id: note.id, sent: note.sent } = draft);
    mount(draft.text, draft.path);
    await save();
  } else if (last && notes.some((n) => n.path === last)) await openNote(last);
  else await newNote();
  ready = true;
  runJob((await chrome.storage.session.get('job')).job);
}

$('setup').addEventListener('submit', (e) => {
  e.preventDefault();
  $('setup-error').hidden = true;
  let origin;
  try {
    // `notes.example.com:8443` parses too, as a scheme of its own.
    ({ origin } = new URL($('server').value.trim()));
    if (!/^https?:/.test(origin)) throw new Error();
  } catch {
    $('setup-error').textContent = "That isn't a web address. Start it with https://";
    $('setup-error').hidden = false;
    return;
  }
  // Asked in the click itself: Chrome only shows the prompt for a user's gesture.
  chrome.permissions.request({ origins: [`${origin}/*`] }).then(async (granted) => {
    try {
      if (!granted) throw new Error('Sink needs permission to reach your server.');
      await signIn(origin);
      await show();
    } catch (err) {
      $('setup-error').textContent = err.message;
      $('setup-error').hidden = false;
    }
  });
});

$('setup-more').addEventListener('click', () => {
  $('setup-menu').hidden = !$('setup-menu').hidden;
  $('setup-more').setAttribute('aria-expanded', String(!$('setup-menu').hidden));
});
$('demo').addEventListener('click', async () => {
  $('setup-menu').hidden = true;
  cfg = { ...cfg, demo: true };
  await chrome.storage.local.set({ cfg, last: 'Welcome.md' });
  show();
});

$('new').addEventListener('click', newNote);
$('find').addEventListener('input', find);
$('find').addEventListener('focus', find);
$('find-bar').addEventListener('clear', find);
$('find').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    $('find').value = '';
    $('results').hidden = true;
    editor?.focus();
  }
  if (e.key === 'Enter') $('results').querySelector('.result')?.click();
});
$('results').addEventListener('click', (e) => {
  const b = e.target.closest('.result');
  if (!b) return;
  $('find').value = '';
  $('results').hidden = true;
  openNote(b.dataset.path);
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#results, #find-bar')) $('results').hidden = true;
  if (!e.target.closest('#setup-menu, #setup-more')) $('setup-menu').hidden = true;
  if (!e.target.closest('#settings, #more')) {
    $('settings').hidden = true;
    $('more').setAttribute('aria-expanded', 'false');
  }
});
$('more').addEventListener('click', () => {
  $('settings').hidden = !$('settings').hidden;
  $('more').setAttribute('aria-expanded', String(!$('settings').hidden));
});
$('folder').addEventListener('change', async () => {
  cfg = { ...cfg, folder: $('folder').value.trim().replace(/^\/+|\/+$/g, '') };
  await chrome.storage.local.set({ cfg });
});
$('allow-all').addEventListener('click', async () => {
  const granted = await chrome.permissions.request({ origins: ['https://*/*', 'http://*/*'] });
  toast(granted ? 'The panel can clip any page now.' : 'Not allowed: use the right-click menu to clip.');
});
$('sign-out').addEventListener('click', () => signOut());

$('clip').addEventListener('click', async () => {
  const page = await currentPage();
  if (page) clipPage(page);
});
$('add-selection').addEventListener('click', async () => {
  const page = await currentPage();
  if (page) addSelection(page);
});
$('add-link').addEventListener('click', async () => {
  const page = await currentPage();
  if (page) insert(mdLink(page));
});

// The todo being added; tried again, it keeps its id, so one that got through without an answer isn't added again.
let unsent = null;
$('todo-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('todo').value.trim();
  // Held until there's an answer: a second Enter would add it twice, and clearing the field would take the next todo too.
  if (!text || $('todo').readOnly) return;
  $('todo').readOnly = true;
  if (text !== unsent?.text) unsent = { text, id: crypto.randomUUID() };
  try {
    // The todo may go into the open note: save it first, and show it with the todo after.
    await flush();
    const added = await api('/todos', { method: 'POST', body: { text, natural: true, client_id: unsent.id } });
    unsent = null;
    $('todo').value = '';
    toast(`Todo added${added.due ? ` for ${added.due}${added.time ? ` ${added.time}` : ''}` : ''}.`);
    if (note.path && added.path === note.path) await openNote(note.path);
  } catch (err) {
    toast(err.message);
  } finally {
    $('todo').readOnly = false;
  }
});

chrome.storage.session.onChanged.addListener((changes) => changes.job?.newValue && runJob(changes.job.newValue));
// Signed out in another window, perhaps to sign in as someone else: what's typed here isn't that account's.
chrome.storage.local.onChanged.addListener(({ cfg: c }) => c && cfg.token && c.newValue?.token !== cfg.token && signOut(true));
// Closing the panel mid-edit: save what's there.
addEventListener('pagehide', () => {
  const text = editor?.getText();
  // A save may not finish in time: the background worker sends this, or the panel does when it next opens.
  if (editor && text !== note.saved && (note.path || !blank(text))) chrome.storage.local.set({ [draftKey]: { ...note, text, server: draftOf() } });
});

const stored = (await chrome.storage.local.get('cfg')).cfg;
if (stored) cfg = { ...cfg, ...stored };
show();
