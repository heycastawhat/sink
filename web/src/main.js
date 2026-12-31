// Only the components the page uses; '@m3e/web/all' doubles the bundle.
import '@m3e/web/theme';
import '@m3e/web/button';
import '@m3e/web/button-group';
import '@m3e/web/icon';
import '@m3e/web/icon-button';
import '@m3e/web/shape';
import '@m3e/web/loading-indicator';
import '@m3e/web/form-field';
import '@m3e/web/search';
import '@m3e/web/fab';
import '@m3e/web/fab-menu';
import '@m3e/web/breadcrumb';
import '@m3e/web/expansion-panel';
import '@m3e/web/switch';
import '@m3e/web/checkbox';
import '@m3e/web/snackbar';
import { api, Unauthorized } from './api.js';
import * as notes from './notes.js';
import { initLayout, layoutPickerHtml, startLayout, wirePicker } from './layout.js';
import { loadPlugins } from './plugin-api.js';
import { bundledPlugins } from './plugins/index.js';
import { askConfirm, showQr } from './dialogs.js';
import { hapticsEnabled, setHaptics } from './haptics.js';
import { copyText, decodeLink, esc, fitMenu } from './util.js';
import { acceptInvite, inviteName, passkeysWork, signInWithPasskey } from './passkey.js';
import { initViewport } from './viewport.js';
import { isErrataOn, setErrataOn, startErrata, writeNote } from './errata.js';

// ---------- helpers ----------

const $ = (id) => document.getElementById(id);
const ic = (name, slot, more = '') => `<m3e-icon name="${esc(name)}"${slot ? ` slot="${slot}"` : ''}${more}></m3e-icon>`;
/** `action` + `onAction` add a button (Undo) to the snackbar. Built here rather than with M3eSnackbar.open so it sits
 * inside <m3e-theme> and picks up the theme's colours (open() appends to <body>, outside them). */
const toast = (msg, { action, onAction, duration = action ? 6000 : 3000 } = {}) => {
  const bar = Object.assign(document.createElement('m3e-snackbar'), { duration, action });
  bar.append(msg);
  bar.addEventListener('toggle', (e) => {
    if (e.newState !== 'closed') return;
    setTimeout(() => bar.remove(), 300);
    if (bar.isActionTaken) onAction?.();
  });
  $('theme').append(bar);
  bar.open = true;
};

const storage = {
  get(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* private mode etc. */
    }
  },
};

const VIEWS = [
  // Inbox is a normal vault folder, promoted here so captured notes have one obvious home.
  { id: 'inbox', label: 'Inbox', icon: 'inbox', hash: '#/notes/Inbox' },
  { id: 'notes', label: 'Notes', icon: 'sticky_note_2', hash: '#/notes' },
  { id: 'todos', label: 'Todos', icon: 'checklist', hash: '#/todos' },
  // Keep's Archive is a folder; the newer layouts list it with the views, as Keep does.
  { id: 'archive', label: 'Archive', icon: 'archive', hash: '#/notes/Archive', desk: true },
];

const ACCENTS = [
  { color: '#6750A4', name: 'Grape' },
  { color: '#006A6A', name: 'Teal' },
  { color: '#B3261E', name: 'Tomato' },
  { color: '#8C5000', name: 'Amber' },
  { color: '#386A20', name: 'Fern' },
  { color: '#0061A4', name: 'Ocean' },
];

function relativeDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

const timeOf = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

// ---------- state ----------

const state = {
  // 'notes', 'todos', 'trash' or 'settings'.
  view: '',
  // Notes: the folder filter and the search text.
  folder: '',
  q: '',
};

// ---------- auth ----------

// The installed app is a share target (manifest.webmanifest): the share sheet opens /shared?title=…&text=…&url=….
// A link (Android often sends it as the text) goes to the clip route, anything else to a new note; the address is
// swapped for that route straight away so reload and back don't share it again.
if (location.pathname === '/shared') {
  const shared = new URLSearchParams(location.search);
  const [title, text, url] = ['title', 'text', 'url'].map((k) => shared.get(k)?.trim() ?? '');
  const link = url || (/^https?:\/\/\S+$/i.test(text) ? text : '');
  const body = title ? `# ${title}\n\n${text}` : text;
  history.replaceState(null, '', link ? `/#/clip?url=${encodeURIComponent(link)}` : body ? `/#/new?text=${encodeURIComponent(body)}` : '/#/new');
}

// The sign-in screen also takes invite links (?invite=…) and the Android app's sign-in (?client=android&…), which
// always show it, even in a browser that's already signed in.
const params = new URLSearchParams(location.search);
const signInParams = ['client', 'device', 'challenge', 'next'].filter((k) => params.has(k)).map((k) => [k, params.get(k)]);

const AFTER_SIGN_IN = 'sink.afterSignIn';

async function boot() {
  if (params.has('invite')) return showInvite(params.get('invite'));
  if (params.has('login')) return showPhoneLogin(params.get('login'));
  if (params.get('client') === 'android') return showLogin();
  try {
    const { subject } = await api.me();
    notes.setDraftOwner(subject);
    showApp();
  } catch (err) {
    if (!(err instanceof Unauthorized)) {
      $('offline').hidden = false;
      return;
    }
    // Signing in comes back to the bare address, so a clip from the bookmarklet or a share waits until then.
    if (/^#\/(clip|new)\?/.test(location.hash)) sessionStorage.setItem(AFTER_SIGN_IN, location.hash);
    showLogin();
  }
}

const retry = $('offline-retry');
retry.addEventListener('click', async () => {
  if (retry.disabled) return;
  retry.disabled = true;
  try {
    await boot();
  } finally {
    retry.disabled = false;
  }
});

function showLogin() {
  $('offline').hidden = true;
  $('app').hidden = true;
  $('login').hidden = false;
  fetch('/api/auth/info')
    .then((r) => r.json())
    .then(({ provider, passkeys }) => {
      if (provider) $('login-label').textContent = `Sign in with ${provider}`;
      $('login-passkey').hidden = !passkeys || !passkeysWork() || params.has('invite') || params.has('login');
      // The Android app opens this screen; with nothing to choose, straight on to the provider.
      if (params.get('client') === 'android' && $('login-passkey').hidden) $('login-submit').click();
    })
    .catch(() => {});
}

function loginError(message) {
  $('login-error').textContent = message;
  $('login-error').hidden = !message;
}

async function showInvite(token) {
  showLogin();
  $('login-submit').hidden = true;
  $('login-passkey').hidden = true;
  // Used already, perhaps by this very person: the usual ways to sign in come back.
  const failed = (err) => {
    loginError(err.message);
    params.delete('invite');
    $('login-submit').hidden = false;
    showLogin();
  };
  try {
    const name = await inviteName(token);
    $('login-tagline').textContent = `${name}, you're invited to keep your notes here. Make a passkey to sign in with: your phone, computer or password manager keeps it, so there's no password.`;
    if (!passkeysWork()) return loginError('This browser can’t make passkeys. Try an up-to-date Chrome, Safari or Firefox.');
    $('invite-accept').hidden = false;
    $('invite-accept').onclick = async () => {
      loginError('');
      try {
        location.replace(await acceptInvite(token));
      } catch (err) {
        if (err.name !== 'NotAllowedError') failed(err);
      }
    };
  } catch (err) {
    failed(err);
  }
}

/** A phone's camera opened the link in a QR code from Settings on a signed-in browser. */
function showPhoneLogin(code) {
  showLogin();
  $('login-submit').hidden = true;
  $('login-tagline').textContent = 'Sign this browser in with the code you scanned?';
  $('phone-accept').hidden = false;
  $('phone-accept').onclick = async () => {
    loginError('');
    const res = await fetch('/api/auth/qr/exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, device: 'Phone browser', cookie: true }),
    });
    if (res.ok) return location.replace('/');
    loginError((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
    $('phone-accept').hidden = true;
    $('login-submit').hidden = false;
  };
}

async function showApp() {
  $('offline').hidden = true;
  $('login').hidden = true;
  $('app').hidden = false;
  notes.loadNotes().catch(() => {});
  notes.loadTodoBadge();
  notes.listenForChanges();
  // Before the first note opens, so its diagrams and commands are there.
  await loadPlugins(
    {
      list: async () => (await api.plugins()).plugins,
      url: (path) => path,
      fetch: (path, init) => fetch(path, { credentials: 'same-origin', ...init }),
      dark: () =>
        theme.getAttribute('scheme') === 'dark' || (theme.getAttribute('scheme') !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches),
    },
    bundledPlugins,
  );
  const after = sessionStorage.getItem(AFTER_SIGN_IN);
  sessionStorage.removeItem(AFTER_SIGN_IN);
  if (after) history.replaceState(null, '', after);
  applyRoute();
  notes.replayOutbox();
  syncReminders().catch(() => {});
  startLayout();
}

$('login-submit').addEventListener('click', () => {
  location.href = `/api/auth/oidc/start?${new URLSearchParams(signInParams.length ? signInParams : [['client', 'web']])}`;
});

$('login-passkey').addEventListener('click', async () => {
  loginError('');
  try {
    location.replace(await signInWithPasskey(Object.fromEntries(signInParams)));
  } catch (err) {
    // NotAllowedError: they closed the passkey prompt.
    if (err.name !== 'NotAllowedError') loginError(err.message);
  }
});

/** Says what went wrong with something in Settings; if it's the session, on to sign-in (the listener below). */
function failed(err) {
  if (err instanceof Unauthorized) throw err;
  toast(err.message);
}

// Any 401 anywhere drops back to login.
window.addEventListener('unhandledrejection', (e) => {
  if (e.reason instanceof Unauthorized) {
    e.preventDefault();
    showLogin();
  }
});

// ---------- theme ----------

const theme = $('theme');

function applyTheme() {
  const scheme = storage.get('scheme') ?? 'auto';
  const accent = storage.get('accent') ?? ACCENTS[0].color;
  theme.setAttribute('scheme', scheme);
  theme.setAttribute('color', accent);
  // CSS can't see the manual scheme override, and a few surfaces need different steps in dark mode.
  theme.toggleAttribute('data-dark', scheme === 'dark' || (scheme === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches));
  document.querySelector('meta[name="theme-color"]').content = accent;
  $('top-theme').querySelector('m3e-icon').setAttribute('name', theme.hasAttribute('data-dark') ? 'light_mode' : 'dark_mode');
}
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

// ---------- routing ----------
// Hash routes so reloads, the back button and links keep their place:
// #/ or #/notes  #/notes/<folder>  #/n/<note path>[?line=N]  #/new[?folder=F&text=T]  #/clip?url=U  #/todos  #/trash  #/settings

function parseHash() {
  const [path, query = ''] = (location.hash.replace(/^#/, '') || '/').split('?');
  const [, first = '', ...rest] = path.split('/');
  const base = { view: 'notes', folder: '', note: null, line: null, draft: false, text: '', clip: null };
  if (!first || first === 'notes') return { ...base, folder: rest.map(decodeLink).join('/') };
  if (first === 'n' && rest.length) {
    const line = new URLSearchParams(query).get('line');
    return { ...base, note: rest.map(decodeLink).join('/'), line: line == null ? null : Number(line) };
  }
  if (first === 'new') {
    const q = new URLSearchParams(query);
    return { ...base, draft: true, folder: q.get('folder') ?? '', text: q.get('text') ?? '', draftId: q.get('draft') };
  }
  if (first === 'clip') return { ...base, clip: new URLSearchParams(query).get('url') };
  if (['todos', 'trash', 'settings'].includes(first)) return { ...base, view: first };
  return base;
}

function applyRoute() {
  const route = parseHash();
  if (route.clip) {
    // The bookmarklet's address: clip once, then leave it out of history so back and reload don't clip again.
    location.replace('#/notes');
    return notes.clipPage(route.clip);
  }
  const viewChanged = route.view !== state.view;
  state.view = route.view;
  if (viewChanged) clearTimeout(searchTimer);
  // A note's address has no folder in it: the grid beside or behind it (Keep, Split, Tabs' Home) stays where it was.
  if (!route.note) state.folder = route.folder;
  renderChrome();
  if (state.view === 'settings') renderSettings();
  if (state.view === 'todos') notes.loadTodos();
  if (state.view === 'trash') notes.loadTrash();
  if (state.view === 'notes') {
    // Opening a note from the grid leaves the folder as it was, and renderChrome has drawn the grid already.
    if (viewChanged || !route.note) notes.setFolder(state.folder);
    if (viewChanged) {
      $('search').value = state.q = '';
      notes.setQuery('');
    }
    if (route.note) notes.openNote(route.note, { line: route.line });
    else if (route.draft) notes.openDraft({ folder: state.folder, text: route.text || undefined, id: route.draftId });
    else if (notes.noteIsOpen()) notes.closeNote();
  }
  if (state.view !== 'notes' && notes.noteIsOpen()) notes.closeNote();
}

window.addEventListener('hashchange', applyRoute);

function renderNav() {
  const archive = state.view === 'notes' && /^archive$/i.test(state.folder);
  const inbox = state.view === 'notes' && /^inbox$/i.test(state.folder);
  const inboxCount = notes.allNotes().filter((n) => /^Inbox\//i.test(n.path)).length;
  const on = (v) =>
    v.id === 'archive'
      ? archive
      : v.id === 'inbox'
        ? inbox
        : v.id === 'notes'
          ? state.view === 'notes' && !archive && !inbox
          : state.view === v.id;
  $('nav-views').innerHTML = VIEWS.map(
    (v) => `<a class="nav-item${on(v) ? ' active' : ''}${v.desk ? ' desk-only' : ''}" href="${v.hash}" title="${v.label}">${ic(v.icon)}<span>${v.label}</span>${v.id === 'inbox' && inboxCount ? `<b class="count">${inboxCount}</b>` : ''}</a>`,
  ).join('');
  notes.paintTodoBadge();
}

/** Sidebar, tab bar, page title and which sections show, for the current route. */
function renderChrome() {
  renderNav();
  for (const a of document.querySelectorAll('.nav-foot [data-route]')) a.classList.toggle('active', a.dataset.route === state.view);
  // The phone tab bar has no Trash tab; it's reached from Settings.
  const tab = state.view === 'trash' ? 'settings' : state.view;
  for (const a of document.querySelectorAll('.tabbar [data-tab]')) a.classList.toggle('active', a.dataset.tab === tab);

  const titles = { notes: state.folder.split('/').pop() || 'Notes', todos: 'Todos', trash: 'Trash', settings: 'Settings' };
  $('view-title').textContent = titles[state.view];

  $('app').dataset.view = state.view;
  $('app').toggleAttribute('data-in-folder', !!state.folder);
  $('search-row').hidden = state.view !== 'notes';
  $('notes').hidden = state.view !== 'notes';
  $('folder-actions').hidden = state.view !== 'notes';
  if (state.view !== 'notes') $('folder-crumbs').hidden = true;
  $('todos').hidden = state.view !== 'todos';
  $('trash').hidden = state.view !== 'trash';
  $('settings').hidden = state.view !== 'settings';
  closeNewMenus();
  notes.renderFolderTree();
  notes.paintTodoBadge();
  if (state.view === 'notes') notes.notesRendered();
  if (state.view === 'todos') notes.todosRendered();
}

// ---------- sync ----------

document.addEventListener('sink:notes', () => {
  renderNav();
  renderSyncCenter();
});

let connection = 'reconnecting';
function renderSync() {
  const count = notes.outbox().length + notes.unsavedDrafts().length;
  const changes = `${count} change${count === 1 ? '' : 's'}`;
  const status = !navigator.onLine ? 'offline' : connection === 'online' && count ? 'pending' : connection;
  const label = {
    offline: count ? `Offline, ${changes} waiting` : 'Offline',
    reconnecting: count ? `Connecting, ${changes} waiting` : 'Connecting…',
    pending: `${changes} waiting`,
    online: 'Synced',
  }[status];
  $('sync-status').dataset.state = status;
  $('sync-status').textContent = label;
  if ($('sync-center-status')) $('sync-center-status').textContent = label;
  renderSyncCenter();
}

document.addEventListener('sink:sync', (e) => {
  connection = e.detail;
  renderSync();
});
document.addEventListener('sink:outbox', renderSync);
window.addEventListener('online', () => {
  renderSync();
  notes.replayOutbox();
});
window.addEventListener('offline', renderSync);

// ---------- search ----------

let searchTimer;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = $('search').value.trim();
    if (state.q && state.view !== 'notes') showResults();
    // In Tabs the open note covers the results: they're on the Home tab.
    else if (state.q && $('app').dataset.layout === 'tabs' && notes.noteIsOpen()) location.hash = notes.folderHash(state.folder);
    notes.setQuery(state.q);
  }, 220);
});
/** From Todos, Trash or Settings (the wide layouts' search bar is always there) to Notes, where results show. */
function showResults() {
  // Already Notes as far as the route goes, or arriving there would clear the search.
  state.view = 'notes';
  location.hash = '#/notes';
}
/** A tag in the sidebar or the details panel: search for it from the top of Notes. */
function searchTag(tag) {
  const q = `#${tag}`;
  $('search').value = state.q = q;
  showResults();
  notes.setQuery(q);
}
$('nav-tags').addEventListener('click', (e) => {
  const a = e.target.closest('[data-tag]');
  if (!a) return;
  e.preventDefault();
  searchTag(a.dataset.tag);
});
document.querySelector('m3e-search-bar').addEventListener('clear', () => {
  state.q = '';
  notes.setQuery('');
});

// ---------- keyboard ----------

document.addEventListener('keydown', (e) => {
  // Cmd/Ctrl+K (or +O, as in Obsidian): the quick switcher, from anywhere, even mid-note.
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'o') && !$('app').hidden) {
    e.preventDefault();
    // Opening a note would leave the dialog's question hanging over it.
    if (!document.querySelector('dialog[open]')) notes.openSwitcher();
    return;
  }
  // Split keeps the grid beside the open note, so its shortcuts work there unless you're in the note.
  const noteHasFocus = notes.noteIsOpen() && ($('app').dataset.layout !== 'split' || e.target.closest('#note-screen'));
  if ($('app').hidden || noteHasFocus || e.target.closest('input, textarea, [contenteditable], dialog')) return;
  if (e.key === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey && state.view !== 'settings') {
    e.preventDefault();
    if (state.view === 'todos') $('todo-text').focus();
    else notes.newNote();
  } else if (e.key === '/' && state.view === 'notes') {
    e.preventDefault();
    $('search').focus();
  }
});

// ---------- settings ----------

async function renderSettings() {
  const el = $('settings');
  const scheme = storage.get('scheme') ?? 'auto';
  const accent = storage.get('accent') ?? ACCENTS[0].color;
  el.innerHTML = `
<section class="setting-card">
  <h2>Appearance</h2>
  <div class="setting-row">
    <div class="grow"><div class="setting-title">Theme</div></div>
    <m3e-button-group id="scheme" variant="connected" size="small">
      ${[['auto', 'brightness_auto', 'System'], ['light', 'light_mode', 'Light'], ['dark', 'dark_mode', 'Dark']]
        .map(([v, icon, label]) => `<m3e-button toggle variant="tonal" data-scheme="${v}"${v === scheme ? ' selected' : ''}>${ic(icon, 'icon')}${label}</m3e-button>`)
        .join('')}
    </m3e-button-group>
  </div>
  <div class="setting-row layout-row">
    <div class="grow"><div class="setting-title">Layout</div><div class="muted small">On big screens; phones keep their own. Follows you to every browser you sign in on.</div></div>
    ${layoutPickerHtml()}
  </div>
  <div class="setting-row">
    <div class="grow"><div class="setting-title">Accent</div><div class="muted small">Buttons and highlights.</div></div>
    <div class="swatches" role="radiogroup" aria-label="Accent colour">
      ${ACCENTS.map((a) => `<button class="swatch${a.color === accent ? ' on' : ''}" data-accent="${a.color}" style="--c:${a.color}" role="radio" aria-checked="${a.color === accent}" aria-label="${a.name}" title="${a.name}"></button>`).join('')}
    </div>
  </div>
  <div class="setting-row">
    <div class="grow">
      <label class="setting-title" for="haptics">Vibration</label>
      <div class="muted small">A short buzz on taps, toggles and ticks. This browser only.</div>
    </div>
    <m3e-switch id="haptics"${hapticsEnabled() ? ' checked' : ''}></m3e-switch>
  </div>
</section>

<section class="setting-card">
  <h2>Notes</h2>
  <div class="setting-row" id="reminders-row" hidden>
    <div class="grow">
      <label class="setting-title" for="reminders">Todo reminders</label>
      <div class="muted small">A notification at a todo's reminder time, or 9am on its due date. This browser only; the Android app has its own.</div>
    </div>
    <m3e-switch id="reminders"></m3e-switch>
  </div>
  <div class="setting-row">
    <div class="grow">
      <label class="setting-title" for="hide-foldered">Keep filed notes in their folders</label>
      <div class="muted small">Home shows only notes that aren't in a folder, and each folder only its own notes, not its subfolders'. Search still finds everything. This browser only.</div>
    </div>
    <m3e-switch id="hide-foldered"${notes.prefs.hideFoldered ? ' checked' : ''}></m3e-switch>
  </div>
  <div class="setting-row">
    <div class="grow">
      <div class="setting-title">Import from Google Keep</div>
      <div class="muted small">In <a href="https://takeout.google.com/" target="_blank" rel="noopener">Google Takeout</a>, export only Keep, then pick the zip here. Notes land in a Keep folder with their checklists, labels, colours, pins and images. Running it again skips notes already imported.</div>
      <div id="keep-status" class="small" aria-live="polite" hidden></div>
    </div>
    <m3e-button id="keep-import" variant="tonal">${ic('upload', 'icon')}Import</m3e-button>
    <input id="keep-file" type="file" accept=".zip,.json,image/*" multiple hidden />
  </div>
  <div class="setting-row">
    <div class="grow">
      <div class="setting-title">Import from Notion</div>
      <div class="muted small">In Notion, Settings → Export all workspace content (or ⋯ → Export on a page), as Markdown &amp; CSV with subpages, then pick the zip here. Pages land in a Notion folder in the same tree, with links, images and databases (as tables). Running it again skips pages already imported.</div>
      <div id="notion-status" class="small" aria-live="polite" hidden></div>
    </div>
    <m3e-button id="notion-import" variant="tonal">${ic('upload', 'icon')}Import</m3e-button>
    <input id="notion-file" type="file" accept=".zip" hidden />
  </div>
  <div class="setting-row">
    <div class="grow">
      <div class="setting-title">Clip web pages</div>
      <div class="muted small">New → Clip a web page saves a page's article as a note, with its address. Or drag this to your bookmarks bar and click it on any page: <a id="clip-bookmarklet" href="javascript:location.href='${esc(location.origin)}/#/clip?url='+encodeURIComponent(location.href)">Clip to Sink</a>. In Chrome, <a href="https://chromewebstore.google.com/detail/sink/mbocbimebnaeojjiinpdbnckhiboghih" target="_blank" rel="noopener">the Sink extension</a> clips pages as you see them, signed-in ones too, and adds a side panel for quick notes and todos.</div>
    </div>
  </div>
  <div class="setting-row">
    <div class="grow">
      <div class="setting-title">Download all notes</div>
      <div class="muted small">Every note and attachment as a zip of plain files, in their folders. Opens in Obsidian or any editor.</div>
    </div>
    <m3e-button id="export-notes" variant="tonal">${ic('download', 'icon')}Download</m3e-button>
  </div>
</section>

<section class="setting-card" id="sync-center">
  <h2>Sync and conflicts</h2>
  <div class="setting-row">
    <div class="grow"><div class="setting-title">This browser</div><div id="sync-center-status" class="muted small"></div></div>
    <m3e-button id="sync-retry" variant="tonal" size="small">Sync now</m3e-button>
  </div>
  <div id="sync-list"></div>
</section>

<section class="setting-card">
  <h2>Public page</h2>
  <p class="muted small">Notes you choose (Share → Show on my public page) are listed here for anyone to read. Nothing else is.</p>
  <div class="setting-row">
    <m3e-form-field variant="outlined" class="grow" hide-subscript>
      <label slot="label" for="public-handle">Name in the address</label>
      <input id="public-handle" autocomplete="off" maxlength="30" />
    </m3e-form-field>
    <m3e-button id="public-save" variant="tonal">Save</m3e-button>
  </div>
  <div class="copy-row" id="public-link" hidden><code id="public-url"></code><m3e-icon-button id="public-open" aria-label="Open public page" title="Open">${ic('open_in_new')}</m3e-icon-button></div>
</section>

<section class="setting-card">
  <h2>AI assistants</h2>
  <p class="muted">Let Claude, ChatGPT, Poke or another assistant search and read your notes, write new ones and add todos.</p>
  <div class="setting-title">Connector URL</div>
  <p class="muted small">Add a custom connector (MCP server) with this URL. You'll sign in here and approve it.</p>
  <div class="copy-row">
    <code id="connect-url">${esc(location.origin)}/mcp</code>
    <m3e-icon-button id="connect-url-copy" aria-label="Copy connector URL" title="Copy">${ic('content_copy')}</m3e-icon-button>
  </div>
  <m3e-expansion-panel class="token-panel">
    <span slot="header">Claude Code, or anything that wants a token</span>
    <p class="muted small">The URL above works with <code>claude mcp add --transport http</code>. For a fixed header instead, make a token:</p>
    <div class="setting-row">
      <m3e-form-field variant="outlined" class="grow" hide-subscript>
        <label slot="label" for="connect-name">Name</label>
        <input id="connect-name" value="Claude Code" />
      </m3e-form-field>
      <m3e-button id="connect-create" variant="tonal">Create token</m3e-button>
    </div>
    <div id="connect-result" hidden>
      <p class="small">Run this once. The token is only shown now.</p>
      <pre id="connect-command" class="command"></pre>
      <m3e-button id="connect-copy" variant="text" size="small">${ic('content_copy', 'icon')}Copy command</m3e-button>
    </div>
  </m3e-expansion-panel>
</section>

<section class="setting-card">
  <h2>Calendar feed</h2>
  <p class="muted">Subscribe in Google or Apple Calendar to see your todos that have a date or reminder. Anyone with the link can read those todos, so keep it private and revoke it if it leaks.</p>
  <div class="setting-row">
    <div class="grow muted small" id="calendar-state"></div>
    <m3e-button id="calendar-revoke" variant="text" hidden>Revoke</m3e-button>
    <m3e-button id="calendar-create" variant="tonal">Create link</m3e-button>
  </div>
  <div id="calendar-result" hidden>
    <p class="small">Add this link as a calendar from URL. It's only shown now.</p>
    <div class="copy-row"><code id="calendar-url"></code><m3e-icon-button id="calendar-copy" aria-label="Copy calendar link" title="Copy">${ic('content_copy')}</m3e-icon-button></div>
  </div>
</section>

<section class="setting-card">
  <h2>Signed-in devices and assistants</h2>
  <div class="setting-row">
    <div class="grow"><div>Sign in on your phone</div><div class="muted small">Scan a code with the Sink app, or your phone's camera to use Sink in its browser.</div></div>
    <m3e-button id="phone-login" variant="tonal">${ic('qr_code_2', 'icon')}Show code</m3e-button>
  </div>
  <div id="connect-tokens" class="token-list"><m3e-loading-indicator></m3e-loading-indicator></div>
</section>

<section class="setting-card" id="people" hidden>
  <h2>People</h2>
  <p class="muted small">Who can sign in. Everyone gets their own notes; nobody can see anyone else's.</p>
  <div class="setting-row">
    <m3e-form-field variant="outlined" class="grow" hide-subscript>
      <label slot="label" for="people-entry">Email or user:name</label>
      <input id="people-entry" autocomplete="off" />
    </m3e-form-field>
    <m3e-button id="people-add" variant="tonal">${ic('person_add', 'icon')}Add</m3e-button>
  </div>
  <m3e-expansion-panel class="token-panel">
    <span slot="header">Invite someone with a passkey</span>
    <p class="muted small">For people without an account at your sign-in provider. They get a link that works once, for 7 days, and make a passkey with it.</p>
    <div class="setting-row">
      <m3e-form-field variant="outlined" class="grow" hide-subscript>
        <label slot="label" for="invite-name">Their name</label>
        <input id="invite-name" autocomplete="off" maxlength="60" />
      </m3e-form-field>
      <m3e-button id="invite-create" variant="tonal">${ic('passkey', 'icon')}Make link</m3e-button>
    </div>
    <div id="invite-result" hidden>
      <p class="small">Send them this link:</p>
      <div class="copy-row"><code id="invite-url"></code><m3e-icon-button id="invite-copy" aria-label="Copy invite link" title="Copy">${ic('content_copy')}</m3e-icon-button></div>
    </div>
  </m3e-expansion-panel>
  <div id="people-list" class="token-list"></div>
</section>

<section class="setting-card compact">
  <h2>Trash</h2>
  <div class="setting-row">
    <div class="grow muted small">Put back or delete notes you've deleted.</div>
    <m3e-button id="open-trash" variant="tonal">${ic('delete', 'icon')}Open trash</m3e-button>
  </div>
</section>

<section class="setting-card">
  <h2>Server</h2>
  <div id="server-info" class="facts"></div>
</section>

<section class="setting-card">
  <h2>Developer</h2>
  <div class="setting-row">
    <div class="grow">
      <label class="setting-title" for="errata">Errata</label>
      <div class="muted small">Write notes about bugs and ideas for Sink itself, and send them to your <a href="https://github.com/ingoau/errata" target="_blank" rel="noopener">Errata</a> server. Alt+Shift+F (Option+Shift+F on a Mac) opens the form anywhere. This browser only.</div>
    </div>
    <m3e-switch id="errata"${isErrataOn() ? ' checked' : ''}></m3e-switch>
  </div>
  <div class="setting-row" id="errata-note-row"${isErrataOn() ? '' : ' hidden'}>
    <div class="grow muted small" id="errata-hint">The first time, it asks for a connection code: Add device in your Errata project.</div>
    <m3e-button id="errata-note" variant="tonal">${ic('edit_note', 'icon')}Write a note</m3e-button>
  </div>
</section>

<section class="setting-card compact">
  <h2>Sign out</h2>
  <div class="setting-row">
    <div class="grow muted small">Signs out this browser. Other devices stay signed in.</div>
    <m3e-button id="logout" variant="tonal">${ic('logout', 'icon')}Sign out</m3e-button>
  </div>
</section>`;
  renderTokens();
  renderPeople();
  renderPublic();
  renderSync();
  const errataHint = $('errata-hint');
  api.me().then(({ errata }) => {
    // Without it the page's security policy blocks the connection, which the form can only call unreachable.
    if (!errata) errataHint.textContent = 'Notes can’t be sent yet: set SINK_ERRATA_URL to your Errata server’s address on the Sink server, then reload.';
  }, () => {});
  showImport('keep');
  showImport('notion');
  pushSubscription().then((push) => {
    if (!push) return;
    $('reminders-row').hidden = false;
    $('reminders').checked = !!push.sub && Notification.permission === 'granted';
  });
  try {
    const { notes: all } = await api.notes();
    $('server-info').innerHTML = [
      ['description', 'Notes', String(all.length)],
      ['dns', 'Address', location.host],
    ]
      .map(([icon, label, value]) => `<div class="fact">${ic(icon)}<span class="fact-label">${label}</span><span class="fact-value">${esc(value)}</span></div>`)
      .join('');
  } catch (err) {
    // Signed out elsewhere: on to the sign-in screen (the unhandledrejection listener).
    if (err instanceof Unauthorized) throw err;
    $('server-info').textContent = err.message;
  }
}

function renderSyncCenter() {
  const list = $('sync-list');
  if (!list) return;
  const row = (icon, title, sub, buttons) => `<div class="token-row">
  <span class="token-icon">${ic(icon)}</span>
  <div class="grow"><div>${esc(title)}</div><div class="muted small">${esc(sub)}</div></div>
  ${buttons.map(([label, attrs]) => `<m3e-button variant="text" size="small" ${attrs}>${label}</m3e-button>`).join('')}
</div>`;
  const open = (hash) => ['Open', `data-sync-open="${esc(hash)}"`];
  const waiting = [
    ...notes.outbox().map((item) => {
      const discard = ['Discard', `data-sync-discard="${esc(item.id)}"`];
      return item.kind === 'todo'
        ? row('checklist', item.body.text, 'Todo', [discard])
        : row('note_add', notes.draftTitle(item.text) || 'Untitled', 'New note', [discard, open(notes.draftHash(item.folder, item.id))]);
    }),
    ...notes.unsavedDrafts().map((d) => row('cloud_off', d.path, 'Unsaved edits', [open(notes.noteHash(d.path))])),
  ];
  const conflicts = notes.conflictNotes().map((n) =>
    row('difference', n.title || n.path, n.path, [n.original ? ['Review', `data-sync-review="${esc(n.path)}"`] : open(notes.noteHash(n.path))]),
  );
  const group = (title, rows) => (rows.length ? `<h3 class="token-group">${title}<span>${rows.length}</span></h3>${rows.join('')}` : '');
  list.innerHTML = group('Waiting to sync', waiting) + group('Conflict copies', conflicts) || '<p class="muted small">Nothing waiting, and no conflict copies.</p>';
}

/** Puts a conflict copy and its note side by side; the result is saved to the note and the copy goes to the trash. */
async function reviewConflict(copyPath) {
  const path = notes.conflictNotes().find((n) => n.path === copyPath)?.original;
  if (!path) return toast('The note this was a copy of is gone.');
  try {
    const [current, mine] = await Promise.all([api.note(path), api.note(copyPath)]);
    const dialog = document.createElement('dialog');
    dialog.className = 'sink-dialog merge-dialog';
    dialog.innerHTML = `<div class="sink-dialog-body">
  <h2>Review conflict</h2>
  <p class="muted small">Edit the result, or keep one side as it is. The conflict copy then goes to the trash.</p>
  <div class="merge-grid">
    <label>${esc(path)}<textarea id="merge-current" readonly></textarea></label>
    <label>Conflict copy<textarea id="merge-mine" readonly></textarea></label>
  </div>
  <label class="merge-result-label">Result<textarea id="merge-result"></textarea></label>
  <div class="dialog-actions">
    <m3e-button variant="text" data-merge="cancel">Cancel</m3e-button>
    <span class="spacer"></span>
    <m3e-button variant="text" data-merge="current">Keep note</m3e-button>
    <m3e-button variant="tonal" data-merge="mine">Keep copy</m3e-button>
    <m3e-button variant="filled" data-merge="result">Save result</m3e-button>
  </div>
</div>`;
    $('theme').append(dialog);
    const box = (id) => dialog.querySelector(`#merge-${id}`);
    box('current').value = box('result').value = current.content;
    box('mine').value = mine.content;
    dialog.addEventListener('close', () => dialog.remove());
    let saving = false;
    dialog.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-merge]')?.dataset.merge;
      if (!act || saving) return;
      if (act === 'cancel') return dialog.close();
      saving = true;
      try {
        const text = act === 'current' ? null : act === 'mine' ? mine.content : box('result').value;
        if (text != null) await api.saveNote(path, text, current.hash, {}, { keep_version: true });
        await api.trashNote(copyPath, mine.hash);
        dialog.close();
        toast('Conflict resolved. The copy is in the trash.');
      } catch (err) {
        toast(
          err instanceof Unauthorized
            ? 'You’re signed out. Sign in from another tab, then save here again.'
            : err.status === 409
              ? 'Changed again while you were reviewing. Close this and review it again.'
              : err.message,
        );
      } finally {
        saving = false;
        notes.loadNotes().catch(() => {});
      }
    });
    dialog.showModal();
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    toast(`Couldn’t open the review: ${err.message}`);
  }
}

async function renderTokens() {
  try {
    const [{ tokens }, me] = await Promise.all([api.tokens(), api.me()]);
    const ago = (ts) => (ts ? `${relativeDay(ts).toLowerCase()} ${timeOf(ts)}` : 'never');
    // Assistant tokens carry the "mcp" scope (made by a connector or the Create token button); the rest are sign-ins.
    const isAssistant = (t) => t.scope === 'mcp';
    const feed = tokens.find((t) => t.scope === 'calendar');
    $('calendar-state').textContent = feed ? `Link active. ${feed.last_used_at ? `Last fetched ${ago(feed.last_used_at)}.` : 'Not fetched yet.'}` : 'No link yet.';
    $('calendar-create').textContent = feed ? 'Replace link' : 'Create link';
    $('calendar-revoke').hidden = !feed;
    $('calendar-revoke').dataset.id = feed?.id ?? '';
    const recent = (a, b) => (b.id === me.tokenId) - (a.id === me.tokenId) || (b.last_used_at ?? 0) - (a.last_used_at ?? 0);
    const row = (t) => `<div class="token-row">
  <span class="token-icon">${ic(isAssistant(t) ? 'hub' : 'devices')}</span>
  <div class="grow"><div>${esc(t.name.replace(/ \(MCP\)$/, ''))}${t.id === me.tokenId ? ' <span class="here">This browser</span>' : ''}</div>
  <div class="muted small">${t.last_used_at ? `Last used ${esc(ago(t.last_used_at))}` : 'Never used'}</div></div>
  ${t.id === me.tokenId ? '' : `<m3e-icon-button data-revoke="${esc(t.id)}" aria-label="Revoke ${esc(t.name)}" title="Revoke">${ic('close')}</m3e-icon-button>`}
</div>`;
    const group = (title, items, empty) =>
      `<h3 class="token-group">${title}<span>${items.length || ''}</span></h3>` +
      (items.length ? items.sort(recent).map(row).join('') : `<p class="muted small">${empty}</p>`);
    $('connect-tokens').innerHTML =
      group('Devices', tokens.filter((t) => !isAssistant(t) && t.scope !== 'calendar'), 'No devices signed in.') +
      group('Assistants', tokens.filter(isAssistant), 'No assistants connected yet. Add one with the connector URL above.');
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    $('connect-tokens').textContent = err.message;
  }
}

/** The owner's list of who may sign in, and the accounts that have. Hidden for everyone else. */
async function renderPeople() {
  try {
    if (!(await api.me()).admin) return;
    const { accounts, allowed, configured, invites } = await api.people();
    // Passkey accounts are on the list as sub:passkey:…; show their name instead.
    const label = (entry) => {
      const account = entry.startsWith('sub:passkey:') && accounts.find((a) => `sub:${a.subject}` === entry);
      return account ? `${esc(account.username ?? 'Passkey')} <span class="muted small">passkey</span>` : esc(entry);
    };
    const ago = (ts) => (ts ? `${relativeDay(ts).toLowerCase()} ${timeOf(ts)}` : 'not yet');
    const row = (icon, title, sub, action = '') => `<div class="token-row">
  <span class="token-icon">${ic(icon)}</span>
  <div class="grow"><div>${title}</div>${sub ? `<div class="muted small">${sub}</div>` : ''}</div>${action}
</div>`;
    const group = (title, rows, empty) =>
      `<h3 class="token-group">${title}<span>${rows.length || ''}</span></h3>` + (rows.length ? rows.join('') : `<p class="muted small">${empty}</p>`);
    const fixed = [...configured.users, ...configured.groups.map((g) => `group: ${g}`), ...(configured.anyone ? ['anyone the provider lets in'] : [])];
    $('people-list').innerHTML =
      group(
        'Allowed',
        [
          ...fixed.map((e) => row('lock', esc(e), 'Set on the server')),
          ...allowed.map((e) =>
            row(e.startsWith('sub:passkey:') ? 'passkey' : 'person', label(e), '', `<m3e-icon-button data-disallow="${esc(e)}" aria-label="Remove ${esc(e)}" title="Remove">${ic('close')}</m3e-icon-button>`),
          ),
        ],
        'Nobody yet.',
      ) +
      (invites.length
        ? group(
            'Invited',
            invites.map((i) =>
              row('schedule_send', esc(i.name), `Link works until ${esc(new Date(i.expires_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))}`, `<m3e-icon-button data-uninvite="${esc(i.id)}" aria-label="Cancel invite for ${esc(i.name)}" title="Cancel invite">${ic('close')}</m3e-icon-button>`),
            ),
            '',
          )
        : '') +
      group(
        'Accounts',
        accounts.map((a) =>
          row(a.owner ? 'shield_person' : 'account_circle', esc(a.email ?? a.username ?? a.subject) + (a.owner ? ' <span class="here">Owner</span>' : ''), a.seen_at ? `Last signed in ${esc(ago(a.seen_at))}` : 'Never signed in'),
        ),
        'Nobody has signed in.',
      );
    $('people').hidden = false;
  } catch (err) {
    if (err instanceof Unauthorized) throw err;
    $('people-list').textContent = err.message;
    $('people').hidden = false;
  }
}

async function renderPublic(handle) {
  try {
    if (handle === undefined) ({ handle } = await api.publishInfo());
    $('public-handle').value = handle ?? '';
    $('public-url').textContent = handle ? `${location.origin}/public/${handle}` : '';
    $('public-link').hidden = !handle;
  } catch (err) {
    failed(err);
  }
}

async function addPerson() {
  const entry = $('people-entry').value.trim();
  if (!entry) return;
  try {
    await api.allowPerson(entry);
    $('people-entry').value = '';
    renderPeople();
  } catch (err) {
    failed(err);
  }
}

$('settings').addEventListener('keydown', (e) => {
  if (e.target.id === 'people-entry' && e.key === 'Enter') addPerson();
});

$('settings').addEventListener('change', (e) => {
  if (e.target.id === 'haptics') setHaptics(e.target.checked);
  if (e.target.id === 'reminders') {
    const on = e.target.checked;
    setReminders(on).catch((err) => {
      e.target.checked = !on;
      failed(err);
    });
  }
  if (e.target.id === 'errata') {
    const on = e.target.checked;
    setErrataOn(on)
      .catch((err) => {
        e.target.checked = !on;
        failed(err);
      })
      .finally(() => {
        if ($('errata-note-row')) $('errata-note-row').hidden = !isErrataOn();
      });
  }
  if (e.target.id === 'hide-foldered') notes.prefs.hideFoldered = e.target.checked;
  if (e.target.id === 'keep-file') runImport('keep', e.target);
  if (e.target.id === 'notion-file') runImport('notion', e.target);
});

/** This browser's service worker and its push subscription (null if it has none), or null without Web Push. */
async function pushSubscription() {
  const reg = 'PushManager' in window && (await navigator.serviceWorker?.getRegistration());
  return reg ? { reg, sub: await reg.pushManager.getSubscription() } : null;
}

// Which account turned reminders on in this browser, so someone else signing in here doesn't get them.
const PUSH_ACCOUNT = 'sink.pushAccount';
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function setReminders(on) {
  const push = await pushSubscription();
  if (!push) return;
  if (push.sub) {
    await api.pushUnsubscribe(push.sub.endpoint).catch(() => {});
    await push.sub.unsubscribe();
  }
  localStorage.removeItem(PUSH_ACCOUNT);
  if (!on) return;
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked for this site');
  const [{ key }, me] = await Promise.all([api.pushKey(), api.me()]);
  const applicationServerKey = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  // The registration can still be installing on a first visit; subscribing needs an active worker.
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  try {
    await api.pushSubscribe(sub.toJSON());
  } catch (err) {
    await sub.unsubscribe();
    throw err;
  }
  localStorage.setItem(PUSH_ACCOUNT, me.subject);
}

/**
 * On each start, makes this browser's subscription match the server: dropped if another account turned it on or the
 * server's key changed (a new database), else sent again, which also restores one the server lost.
 */
async function syncReminders() {
  const push = await pushSubscription();
  if (!push?.sub || Notification.permission !== 'granted') return;
  const [{ key }, me] = await Promise.all([api.pushKey(), api.me()]);
  const owner = localStorage.getItem(PUSH_ACCOUNT) ?? me.subject;
  const subKey = push.sub.options.applicationServerKey;
  if (owner !== me.subject || (subKey && b64u(subKey) !== key)) {
    localStorage.removeItem(PUSH_ACCOUNT);
    return push.sub.unsubscribe();
  }
  await api.pushSubscribe(push.sub.toJSON());
  localStorage.setItem(PUSH_ACCOUNT, me.subject);
}

// What each import last said. Leaving Settings and coming back redraws the page while one is still running.
const imports = {};
function showImport(kind) {
  const [status, now] = [$(`${kind}-status`), imports[kind]];
  if (!status || !now) return;
  status.hidden = false;
  status.textContent = now.text;
  $(`${kind}-import`).disabled = now.running;
}

/** Google Keep and Notion imports from Settings: loaded only when used. */
async function runImport(kind, input) {
  const files = [...input.files];
  input.value = '';
  if (!files.length) return;
  const show = (text, running = true) => {
    imports[kind] = { text, running };
    showImport(kind);
  };
  show('Reading…');
  try {
    const run = kind === 'keep' ? (await import('./keep-import.js')).importKeep : (await import('./notion-import.js')).importNotion;
    const r = await run(files, (done, total) => show(`Importing ${done} of ${total}…`));
    show(
      [`Imported ${r.imported} note${r.imported === 1 ? '' : 's'}`, r.skipped && `skipped ${r.skipped} already here`, r.failed && `${r.failed} failed`]
        .filter(Boolean)
        .join(', ') + '.',
      false,
    );
    notes.loadNotes();
  } catch (err) {
    show(err.message, false);
    if (err instanceof Unauthorized) throw err;
  }
}

const copy = (id) => copyText($(id).textContent).then(() => toast('Copied'), () => toast("Couldn't copy: select the text instead"));

$('settings').addEventListener('click', async (e) => {
  if (e.target.closest('#clip-bookmarklet')) {
    e.preventDefault();
    return toast('Drag it to your bookmarks bar');
  }
  const scheme = e.target.closest('[data-scheme]');
  if (scheme) {
    storage.set('scheme', scheme.dataset.scheme);
    applyTheme();
    for (const b of document.querySelectorAll('[data-scheme]')) b.selected = b === scheme;
    return;
  }
  const accent = e.target.closest('[data-accent]');
  if (accent) {
    storage.set('accent', accent.dataset.accent);
    applyTheme();
    for (const b of document.querySelectorAll('[data-accent]')) {
      b.classList.toggle('on', b === accent);
      b.setAttribute('aria-checked', String(b === accent));
    }
    return;
  }
  const revoke = e.target.closest('[data-revoke]');
  if (revoke) {
    if (!(await askConfirm({ title: 'Revoke this?', body: 'That device or assistant gets signed out.', action: 'Revoke', danger: true }))) return;
    await api.revokeToken(revoke.dataset.revoke).catch(failed);
    return renderTokens();
  }
  const uninvite = e.target.closest('[data-uninvite]');
  if (uninvite) {
    await api.cancelInvite(uninvite.dataset.uninvite).catch(failed);
    return renderPeople();
  }
  const disallow = e.target.closest('[data-disallow]');
  if (disallow) {
    const ok = await askConfirm({ title: 'Remove this person?', body: 'They get signed out and can’t sign in again. Their notes stay on the server.', action: 'Remove', danger: true });
    if (!ok) return;
    await api.disallowPerson(disallow.dataset.disallow).catch(failed);
    return renderPeople();
  }
  const sync = e.target.closest('[data-sync-open], [data-sync-review], [data-sync-discard]')?.dataset;
  if (sync?.syncOpen) return void (location.hash = sync.syncOpen);
  if (sync?.syncReview) return reviewConflict(sync.syncReview);
  if (sync?.syncDiscard) {
    const ok = await askConfirm({ title: 'Discard this?', body: 'It hasn’t reached the server, so it can’t be got back.', action: 'Discard', danger: true });
    if (ok) notes.discardWaiting(sync.syncDiscard);
    return;
  }
  const id = e.target.closest('[id]')?.id;
  if (id === 'people-add') {
    addPerson();
  } else if (id === 'invite-create') {
    try {
      const { url } = await api.invitePerson($('invite-name').value.trim());
      $('invite-url').textContent = url;
      $('invite-result').hidden = false;
      $('invite-name').value = '';
      renderPeople();
    } catch (err) {
      failed(err);
    }
  } else if (id === 'public-save') {
    try {
      renderPublic((await api.setHandle($('public-handle').value.trim() || null)).handle);
      toast('Saved');
    } catch (err) {
      failed(err);
    }
  } else if (id === 'public-open') {
    window.open($('public-url').textContent, '_blank', 'noopener');
  } else if (id === 'invite-copy') {
    await copy('invite-url');
  } else if (id === 'connect-url-copy') {
    await copy('connect-url');
  } else if (id === 'connect-copy') {
    await copy('connect-command');
  } else if (id === 'connect-create') {
    const name = $('connect-name').value.trim() || 'MCP client';
    try {
      const { token } = await api.createToken(name);
      $('connect-command').textContent =
        `claude mcp add --transport http --scope user sink ${location.origin}/mcp \\\n  --header "Authorization: Bearer ${token}"`;
      $('connect-result').hidden = false;
      renderTokens();
    } catch (err) {
      failed(err);
    }
  } else if (id === 'phone-login') {
    try {
      const { url, expiresIn } = await api.phoneLogin();
      await showQr({
        title: 'Sign in on your phone',
        body: 'Scan this with the Sink app (Scan sign-in code) or your phone’s camera. It works once, for 5 minutes, and signs the phone into this account, so don’t share it.',
        url,
        ttl: expiresIn,
      });
      renderTokens();
    } catch (err) {
      failed(err);
    }
  } else if (id === 'calendar-create') {
    const replacing = !$('calendar-revoke').hidden;
    if (replacing && !(await askConfirm({ title: 'Replace the calendar link?', body: 'Calendars subscribed to the old link stop updating.', action: 'Replace', danger: true }))) return;
    try {
      const { token } = await api.createCalendarToken();
      $('calendar-url').textContent = `${location.origin}/api/calendar/${token}.ics`;
      $('calendar-result').hidden = false;
      renderTokens();
    } catch (err) {
      failed(err);
    }
  } else if (id === 'calendar-copy') {
    await copy('calendar-url');
  } else if (id === 'calendar-revoke') {
    if (!(await askConfirm({ title: 'Revoke the calendar link?', body: 'Calendars subscribed to it stop updating.', action: 'Revoke', danger: true }))) return;
    await api.revokeToken($('calendar-revoke').dataset.id).catch(failed);
    $('calendar-result').hidden = true;
    renderTokens();
  } else if (id === 'export-notes') {
    location.href = '/api/notes/export';
  } else if (id === 'keep-import' || id === 'notion-import') {
    $(id.replace('import', 'file')).click();
  } else if (id === 'errata-note') {
    writeNote().catch(failed);
  } else if (id === 'open-trash') {
    location.hash = '#/trash';
  } else if (id === 'sync-retry') {
    notes.loadNotes().catch(() => {});
    notes.replayOutbox();
  } else if (id === 'logout') {
    try {
      // Only the server can end the session: without it, the next reload would be signed in again.
      await api.me();
      // The next person to sign in on this browser shouldn't get these reminders.
      await setReminders(false).catch(() => {});
      await api.logout();
    } catch (err) {
      if (!(err instanceof Unauthorized)) return toast("Couldn't sign out: the server can't be reached");
    }
    notes.setDraftOwner(null);
    showLogin();
  }
});

// ---------- new note / todo ----------

// One list of things to make, shown as the phone's FAB menu and the desktop "New" menu.
const NEW_ITEMS = [
  { id: 'note', label: 'Note', icon: 'edit', run: () => notes.newNote() },
  { id: 'todo', label: 'Todo', icon: 'add_task', run: () => notes.quickTodo() },
  { id: 'folder', label: 'Folder', icon: 'create_new_folder', run: () => notes.newFolderHere(state.view === 'notes' ? state.folder : '') },
  { id: 'board', label: 'Board', icon: 'draw', run: () => notes.newBoard() },
  { id: 'clip', label: 'Clip a web page', icon: 'link', run: () => notes.clipPage() },
  { id: 'pdf', label: 'PDF', icon: 'picture_as_pdf', run: () => notes.pickPdfs(state.view === 'notes' ? state.folder : '') },
  { id: 'template', label: 'From template', icon: 'content_copy', run: () => notes.newFromTemplate() },
];
const itemHtml = (cls) =>
  NEW_ITEMS.map((it) => `<button class="${cls}" role="menuitem" data-new="${it.id}">${ic(it.icon)}<span>${it.label}</span></button>`).join('');
// Phone: Material's own FAB menu (the same component as the M3 playground); desktop: a menu under "New".
$('new-fab-menu').innerHTML = NEW_ITEMS.map(
  (it) => `<m3e-fab-menu-item data-new="${it.id}">${ic(it.icon, 'icon')}${it.label}</m3e-fab-menu-item>`,
).join('');
$('new-menu').innerHTML = itemHtml('new-item');

function closeNewMenus() {
  $('new-fab-menu').hidePopover?.();
  $('new-menu').hidden = true;
  for (const b of document.querySelectorAll('#add-btn, [data-new-tab]')) b.setAttribute('aria-expanded', 'false');
}

let newMenuAnchor;
/** The New menu under `anchor`: the New button, or the Tabs layout's + tab. */
function openNewMenu(anchor) {
  newMenuAnchor = anchor;
  const open = $('new-menu').hidden;
  closeNewMenus();
  if (!open) return;
  const r = anchor.getBoundingClientRect();
  // Under the button, kept on screen when the button is near the right edge.
  Object.assign($('new-menu').style, { left: `${Math.min(r.left, innerWidth - 240)}px`, top: `${r.bottom + 6}px` });
  $('new-menu').hidden = false;
  fitMenu($('new-menu'));
  anchor.setAttribute('aria-expanded', 'true');
  $('new-menu').querySelector('button')?.focus();
}

$('add-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  openNewMenu($('add-btn'));
});
for (const box of ['new-fab-menu', 'new-menu']) {
  $(box).addEventListener('click', (e) => {
    const item = NEW_ITEMS.find((it) => it.id === e.target.closest('[data-new]')?.dataset.new);
    if (!item) return;
    closeNewMenus();
    // A dialog gives focus back to what had it, and the menu is gone by then.
    if (box === 'new-menu') newMenuAnchor.focus();
    item.run();
  });
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('#fab-menu, #new-menu, #add-btn, [data-new-tab]')) closeNewMenus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('new-menu').hidden) {
    closeNewMenus();
    newMenuAnchor.focus();
  }
});

const markScrolled = () => document.querySelector('.main-head').classList.toggle('scrolled', $('main').scrollTop + scrollY > 4);
$('main').addEventListener('scroll', markScrolled, { passive: true });
addEventListener('scroll', markScrolled, { passive: true });

initViewport();
startErrata(failed);

notes.initNotes({ toast, navigate: (hash) => (location.hash = hash) });
notes.wireNotes();
initLayout({
  toast,
  openNewMenu,
  searchTag,
  toggleTheme: () => {
    storage.set('scheme', theme.hasAttribute('data-dark') ? 'light' : 'dark');
    applyTheme();
  },
});
wirePicker($('settings'));

boot();
if ('serviceWorker' in navigator && !import.meta.env.DEV) navigator.serviceWorker.register('/sw.js');

// After an update the server no longer has the parts this page hasn't loaded yet (the board editor, diagrams).
window.addEventListener('vite:preloadError', async () => {
  const page = await fetch('/', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
  const script = new URL(document.querySelector('script[type="module"][src]').src).pathname;
  if (page && !page.includes(script)) toast('Sink was updated. Reload to use this.', { action: 'Reload', onAction: () => location.reload() });
});

// An installed app can stay open for days on an old bundle even after its worker updates. Compare the hashed
// entry script in a fresh index.html with the one that's running here.
const runningEntry = document.querySelector('script[type=module][src]')?.getAttribute('src');
let lastUpdateCheck = 0;
async function checkForUpdate() {
  if (import.meta.env.DEV || document.hidden || Date.now() - lastUpdateCheck < 60_000) return;
  lastUpdateCheck = Date.now();
  const html = await fetch('/', { cache: 'no-store' })
    .then((r) => (r.ok ? r.text() : ''))
    .catch(() => '');
  const entry = new DOMParser().parseFromString(html, 'text/html').querySelector('script[type=module][src]')?.getAttribute('src');
  if (!entry || entry === runningEntry) return;
  toast('A new version of Sink is ready', {
    action: 'Reload',
    duration: 0,
    onAction: async () => {
      if (await notes.saveForReload()) location.reload();
      else toast("Couldn't save the note, so not reloading yet");
    },
  });
}
document.addEventListener('visibilitychange', checkForUpdate);
setInterval(checkForUpdate, 30 * 60_000);
