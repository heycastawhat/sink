import { expect, mock, test } from 'bun:test';

// Exercise the panel's real event handlers with an in-memory editor and a fake server.
for (const name of ['theme', 'button', 'icon', 'icon-button', 'form-field', 'search', 'snackbar']) {
  mock.module('@m3e/web/' + name, () => ({}));
}
mock.module('./src/demo.js', () => ({ demoApi: () => ({ notes: [] }) }));
let editor;
mock.module('../web/src/editor.js', () => ({
  createEditor({ doc, onChange, resolveEmbed }) {
    return (editor = { resolveEmbed, getText: () => doc, edit(text) { doc = text; onChange(text); }, destroy() {}, focus() {},
      view: { state: { selection: { main: { head: 0 } }, doc: { sliceString: () => '' } }, dispatch({ changes }) { doc = changes.insert + doc; onChange(doc); }, focus() {} } });
  },
}));

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, { dataset: {},
    addEventListener(type, fn) { this[type] = fn; },
    append() {}, remove() {}, replaceChildren() {}, focus() {},
  });
  return elements.get(id);
}
globalThis.document = { getElementById: element, createElement: element, addEventListener() {} };
globalThis.addEventListener = () => {};
globalThis.chrome = { storage: {
  local: { onChanged: { addListener() {} }, async get() { return { cfg: { token: 'test', server: 'https://example.test' } }; }, async set() {}, async remove() {} },
  session: { onChanged: { addListener() {} }, async get() { return {}; } },
} };
let request;
globalThis.fetch = async (url, opts) => {
  if (url.endsWith('/api/notes') && opts.method === 'GET') return Response.json({ notes: [] });
  return request(url, JSON.parse(opts.body));
};
await import('./src/panel.js');
await Bun.sleep(0);

test('failed saves keep the editor open through new note and sign-out, and conflict copies retain later edits', async () => {
  const draft = editor;
  const text = '# ' + 'a'.repeat(240);
  draft.edit(text);
  request = () => Response.json({}, { status: 503 });
  await element('new').click();
  await element('sign-out').click();
  expect(editor).toBe(draft);
  expect(editor.getText()).toBe(text);

  const calls = [];
  request = (url, body) => {
    calls.push({ url, body });
    if (calls.length === 1) {
      draft.edit('next edit');
      return Response.json({ path: 'original.md', hash: 'first' });
    }
    if (calls.length === 2) return Response.json({}, { status: 409 });
    if (calls.length === 3) {
      draft.edit('typed during conflict');
      return Response.json({ path: 'copy.md', hash: 'second' });
    }
    return Response.json({ hash: 'third' });
  };
  await element('new').click();
  expect(calls[0].body.title).toHaveLength(200);
  expect(calls[0].body.content).toBe(text);
  expect(editor).toBe(draft);
  await element('new').click();
  expect(editor).toBe(draft);
  await element('new').click();
  expect(calls[3].url).toEndWith('/notes/file?path=copy.md');
  expect(calls[3].body).toEqual({ content: 'typed during conflict', base_hash: 'second' });
  expect(editor).not.toBe(draft);
});

test('a revoked token leaves unsaved text available to copy without retrying under another account', async () => {
  editor.edit('unsaved draft');
  request = () => Response.json({}, { status: 401 });
  await element('new').click();
  expect(element('draft').value).toBe('unsaved draft');
  expect(element('recovery').hidden).toBe(false);
  expect(element('main').hidden).toBe(true);
});

// Opens the panel afresh (its own module state) on the given storage, and hands back what the browser would call.
let boots = 0;
async function openPanel({ local, api, windowId = 1 }) {
  const session = {};
  const on = {};
  globalThis.addEventListener = (type, fn) => (on[type] = fn);
  globalThis.chrome = {
    windows: { async getCurrent() { return { id: windowId }; } },
    storage: {
      local: {
        onChanged: { addListener(fn) { on.local = fn; } },
        async get(keys) { return structuredClone(keys ? Object.fromEntries([keys].flat().map((k) => [k, local[k]])) : local); },
        async set(values) { Object.assign(local, structuredClone(values)); },
        async remove(keys) { for (const key of [keys].flat()) delete local[key]; },
      },
      session: {
        onChanged: { addListener(fn) { on.job = (job) => { session.job = job; fn({ job: { newValue: job } }); }; } },
        async get() { return { ...session }; },
        async remove(key) { delete session[key]; },
      },
    },
  };
  globalThis.fetch = async (url, opts = {}) => api(`${opts.method} ${url.replace('https://example.test/api', '')}`, opts.body && JSON.parse(opts.body), opts.signal);
  editor = null;
  await import(`./src/panel.js?${++boots}`);
  await Bun.sleep(5);
  return on;
}
const signedIn = () => ({ cfg: { token: 'test', server: 'https://example.test', folder: 'Inbox', demo: false } });

test("text that couldn't be saved is still there when the panel is opened again", async () => {
  const local = signedIn();
  const ids = [];
  const api = (route, body) => {
    if (route === 'POST /notes') ids.push(body.client_id);
    return route === 'GET /notes' ? Response.json({ notes: [] }) : Response.json({}, { status: 503 });
  };
  const on = await openPanel({ local, api });
  editor.edit('offline idea');
  await element('new').click();
  expect(element('status').textContent).toMatch(/retrying|will save/);
  on.pagehide();
  await Bun.sleep(5);
  await openPanel({ local, api });
  expect(editor.getText()).toBe('offline idea');
  // Every try has the note's own id, so the server makes one note even if an earlier one had got through.
  expect(ids.length).toBeGreaterThan(1);
  expect(new Set(ids).size).toBe(1);
});

test('a link sent while the panel is still loading its notes goes into the note', async () => {
  let loaded;
  const notes = new Promise((resolve) => (loaded = resolve));
  const on = await openPanel({ local: signedIn(), api: () => notes });
  on.job({ kind: 'link', url: 'https://a.test/', title: 'A page', at: Date.now() });
  await Bun.sleep(5);
  loaded(Response.json({ notes: [] }));
  await Bun.sleep(5);
  expect(editor.getText()).toContain('[A page](https://a.test/)');
});

test("adding a todo to the note that's open doesn't make the next edit a conflict", async () => {
  let file = '# Todo\n';
  const posted = [];
  await openPanel({
    local: { ...signedIn(), last: 'Todo.md' },
    api: (route, body) => {
      const now = () => ({ path: 'Todo.md', hash: file, content: file });
      if (route === 'GET /notes') return Response.json({ notes: [{ path: 'Todo.md' }] });
      if (route === 'POST /todos') file += `- [ ] ${body.text}\n`;
      if (route === 'POST /notes') posted.push(body.title);
      if (route.startsWith('PUT')) {
        if (body.base_hash !== file) return Response.json({ current: now() }, { status: 409 });
        file = body.content;
      }
      return Response.json(now());
    },
  });
  element('todo').value = 'buy milk';
  await element('todo-form').submit({ preventDefault() {} });
  editor.edit(`${editor.getText()}typed after`);
  await element('new').click();
  expect(posted).toEqual([]);
  expect(file).toBe('# Todo\n- [ ] buy milk\ntyped after');
});

test('a page clipped in one window is not clipped again by the panel in another', async () => {
  const clips = [];
  const api = (route) => {
    if (route === 'POST /clip') clips.push(route);
    return Response.json(route === 'GET /notes' ? { notes: [] } : { path: 'Inbox/A.md', hash: 'h', content: 'x' });
  };
  const here = await openPanel({ local: signedIn(), api, windowId: 1 });
  const job = { kind: 'page', url: 'https://a.test/', title: 'A', html: '<p>x</p>', windowId: 1, at: Date.now() };
  here.job(job);
  await Bun.sleep(5);
  const there = await openPanel({ local: signedIn(), api, windowId: 2 });
  there.job(job);
  await Bun.sleep(5);
  expect(clips).toHaveLength(1);
});

// A server with one note that can lose its answers, or refuse the token.
function fakeServer(text) {
  const server = { text, posted: [], loseAnswer: false, status: 200 };
  server.api = (route, body) => {
    if (server.status !== 200) return Response.json({}, { status: server.status });
    const now = () => ({ path: 'Trip.md', hash: `#${server.text}`, content: server.text });
    if (route === 'GET /notes') return Response.json({ notes: [{ path: 'Trip.md' }] });
    if (route === 'POST /notes') return server.posted.push(body.content), Response.json({ path: 'Inbox/New.md', hash: 'h' });
    if (route.startsWith('PUT')) {
      if (body.base_hash !== now().hash) return Response.json({ current: now() }, { status: 409 });
      server.text = body.content;
      if (server.loseAnswer) {
        server.loseAnswer = false;
        throw new TypeError('Failed to fetch');
      }
    }
    return Response.json(now());
  };
  return server;
}

test("a save that landed without its answer isn't a conflict with the next one", async () => {
  const server = fakeServer('socks');
  await openPanel({ local: { ...signedIn(), last: 'Trip.md' }, api: server.api });
  editor.edit('socks, hat');
  server.loseAnswer = true;
  await element('new').click();
  editor.edit('socks, hat, map');
  await element('new').click();
  expect(server.posted).toEqual([]);
  expect(server.text).toBe('socks, hat, map');
});

test('text in panels closed together while the server is away is all saved by the next one', async () => {
  const local = { ...signedIn(), last: 'Trip.md' };
  const server = fakeServer('socks');
  const one = await openPanel({ local, api: server.api });
  editor.edit('socks, hat');
  const first = editor;
  const two = await openPanel({ local: Object.assign(local, { last: null }), api: server.api });
  editor.edit('an idea');
  server.status = 503;
  two.pagehide();
  editor = first;
  one.pagehide();
  await Bun.sleep(5);
  server.status = 200;
  await openPanel({ local, api: server.api });
  expect(server.text).toBe('socks, hat');
  expect(server.posted).toEqual(['an idea']);
  expect(Object.keys(local).filter((k) => k.startsWith('draft'))).toEqual([]);
});

test('text left in a closed panel can be copied when the session turns out to have ended', async () => {
  const local = { ...signedIn(), last: 'Trip.md' };
  const server = fakeServer('socks');
  const on = await openPanel({ local, api: server.api });
  editor.edit('socks, hat');
  on.pagehide();
  element('draft').value = '';
  element('recovery').hidden = true;
  server.status = 401;
  await openPanel({ local, api: server.api });
  expect(element('draft').value).toBe('socks, hat');
  expect(element('recovery').hidden).toBe(false);
});

test("a window still on an old token doesn't sign out the account signed in since", async () => {
  const local = signedIn();
  const server = fakeServer('socks');
  await openPanel({ local, api: server.api });
  local.cfg = { ...local.cfg, token: 'newer' };
  server.status = 401;
  editor.edit('typed here');
  await element('new').click();
  expect(element('draft').value).toBe('typed here');
  expect(local.cfg.token).toBe('newer');
});

test('typing in a note that just became private ends in one copy, not a panel that can never leave it', async () => {
  const local = { ...signedIn(), last: 'Trip.md' };
  const server = fakeServer('socks');
  const { api } = server;
  server.api = (route, body) => (route.startsWith('PUT') ? Response.json({ error: 'note not found' }, { status: 404 }) : api(route, body));
  const on = await openPanel({ local, api: server.api });
  const before = editor;
  editor.edit('---\nprivate: true\n---\nsocks');
  await element('new').click();
  expect(editor).not.toBe(before);
  expect(server.posted).toEqual(['---\nprivate: true\n---\nsocks']);

  // The same when the panel closes on it.
  Object.assign(local, { last: 'Trip.md' });
  const again = await openPanel({ local, api: server.api });
  editor.edit('typed later');
  again.pagehide();
  await openPanel({ local, api: server.api });
  expect(server.posted.slice(1)).toEqual(['typed later']);
  expect(editor.getText()).toBe('socks');
});

test('a todo entered twice before the server answers is added once, and a retry of it too', async () => {
  const added = [];
  let answer;
  await openPanel({
    local: signedIn(),
    api: async (route, body) => {
      if (route !== 'POST /todos') return Response.json({ notes: [] });
      added.push(body);
      await new Promise((resolve) => (answer = resolve));
      return added.length === 1 ? Response.json({}, { status: 502 }) : Response.json({ path: 'Todo.md' });
    },
  });
  const submit = () => element('todo-form').submit({ preventDefault() {} });
  element('todo').value = 'buy milk';
  const first = submit();
  await submit();
  answer();
  await first;
  expect(added).toHaveLength(1);
  expect(element('todo').value).toBe('buy milk');
  const second = submit();
  await Bun.sleep(1);
  answer();
  await second;
  expect(added[1].client_id).toBe(added[0].client_id);
  expect(element('todo').value).toBe('');
});

test('a link to a page with brackets in its address stays whole', async () => {
  const on = await openPanel({ local: signedIn(), api: () => Response.json({ notes: [] }) });
  on.job({ kind: 'link', url: 'https://a.test/Sink_(film', title: 'Sink', at: Date.now() });
  await Bun.sleep(5);
  expect(editor.getText()).toContain('[Sink](https://a.test/Sink_%28film)');
});

test("the demo doesn't ask the last server for images", async () => {
  const asked = [];
  const { cfg } = signedIn();
  await openPanel({ local: { cfg: { ...cfg, token: '', demo: true } }, api: (route) => (asked.push(route), Response.json({})) });
  await expect(editor.resolveEmbed('cat.png')).rejects.toThrow();
  expect(asked).toEqual([]);
});

test('the worker passes on what was selected in a frame, and says so when a page is too big to store', async () => {
  const on = {};
  const jobs = [];
  const local = signedIn();
  let page = { url: 'https://a.test/', title: 'A', selection: '', html: '<p>x</p>' };
  const listen = (name) => ({ addListener: (fn) => (on[name] = fn) });
  globalThis.chrome = {
    runtime: { onInstalled: listen('installed'), onStartup: listen('startup') },
    contextMenus: { onClicked: listen('menu') },
    commands: { onCommand: listen('command') },
    sidePanel: { open() {} },
    scripting: { executeScript: async () => [{ result: page }] },
    storage: {
      local: {
        onChanged: listen('local'),
        async get(key) { return structuredClone(key ? { [key]: local[key] } : local); },
        async set(values) { Object.assign(local, values); },
        async remove(key) { delete local[key]; },
      },
      session: {
        async set({ job }) {
          if (job.html.length > 100) throw new Error('Session storage quota bytes exceeded.');
          jobs.push(job);
        },
      },
    },
  };
  await import('./src/background.js');
  on.menu({ menuItemId: 'selection', selectionText: 'a < b' }, { id: 1, windowId: 1 });
  await Bun.sleep(1);
  expect(jobs[0]).toMatchObject({ kind: 'selection', selection: 'a &lt; b' });
  page = { ...page, html: 'x'.repeat(101) };
  on.menu({ menuItemId: 'page' }, { id: 1, windowId: 1 });
  on.menu({ menuItemId: 'link' }, { id: 1, windowId: 1 });
  await Bun.sleep(1);
  expect(jobs.slice(1).map((j) => j.kind).sort()).toEqual(['link', 'page']);

  // Text left when the browser quit goes up as it starts again.
  const server = fakeServer('socks');
  globalThis.fetch = async (url, opts) => server.api(`${opts.method} ${url.replace('https://example.test/api', '')}`, JSON.parse(opts.body));
  local['draft-1'] = { path: 'Trip.md', hash: '#socks', saved: 'socks', text: 'socks, hat', server: 'https://example.test' };
  local['draft-2'] = { path: null, hash: null, saved: '', id: 'n', text: 'an idea', server: 'https://example.test' };
  await on.startup();
  expect(server.text).toBe('socks, hat');
  expect(server.posted).toEqual(['an idea']);
  expect(Object.keys(local).filter((k) => k.startsWith('draft'))).toEqual([]);
});

test('a title is never cut through the middle of an emoji', async () => {
  const { titleOf } = await import('./src/save.js');
  expect(titleOf(`${'a'.repeat(59)}🐴 and more`)).toBe('a'.repeat(59));
  expect(titleOf(`# ${'a'.repeat(199)}🐴`)).toBe('a'.repeat(199));
  expect(titleOf('- [ ] 🐴 feed')).toBe('🐴 feed');
});

test('a server address with no https:// says so instead of doing nothing', async () => {
  await openPanel({ local: { cfg: { server: '', token: '', folder: 'Inbox', demo: false } }, api: () => Response.json({}) });
  element('server').value = 'notes.example.com:8443';
  element('setup').submit({ preventDefault() {} });
  expect(element('setup-error').hidden).toBe(false);
  expect(element('setup-error').textContent).toContain('https://');
});

test("text another window couldn't save is offered on signing out, not thrown away", async () => {
  const local = { ...signedIn(), last: 'Trip.md' };
  const server = fakeServer('socks');
  await openPanel({ local, api: server.api });
  // The other window closed on a note that had changed elsewhere, so the background worker had to leave its text.
  local['draft-other'] = { path: 'Trip.md', hash: '#old', saved: 'old', text: 'socks, hat', server: 'https://example.test' };
  element('draft').value = '';
  element('recovery').hidden = true;
  await element('sign-out').click();
  await Bun.sleep(5);
  expect(local.cfg.token).toBe('');
  expect(element('draft').value).toBe('socks, hat');
  expect(element('recovery').hidden).toBe(false);
});

test("text in a window left on the last account isn't sent to the one signed in since", async () => {
  const { sendDrafts } = await import('./src/save.js');
  const local = { ...signedIn(), last: 'Trip.md' };
  const server = fakeServer('socks');
  const on = await openPanel({ local, api: server.api });
  editor.edit("the first account's idea");
  for (const token of ['', 'second']) {
    const was = local.cfg;
    local.cfg = { ...was, token };
    on.local?.({ cfg: { oldValue: was, newValue: local.cfg } });
    await Bun.sleep(5);
  }
  on.pagehide();
  await sendDrafts();
  expect(server.text).toBe('socks');
  expect(server.posted).toEqual([]);
  expect(element('draft').value).toBe("the first account's idea");
  expect(local.cfg.token).toBe('second');
});

// Requests that never answer end after `ms`, as a browser's do after the panel's own limit.
async function hanging(ms, run) {
  const { timeout } = AbortSignal;
  AbortSignal.timeout = () => timeout.call(AbortSignal, ms);
  try {
    await run((signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  } finally {
    AbortSignal.timeout = timeout;
  }
}
const leftBehind = () =>
  Object.fromEntries(['one', 'two', 'three'].map((text, i) => [`draft-${i}`, { path: null, hash: null, saved: '', id: text, text, server: 'https://example.test' }]));

test("a server that never answers doesn't keep the panel from opening with the text left in it", () =>
  hanging(50, async (never) => {
    const local = { ...signedIn(), ...leftBehind() };
    const asked = [];
    await openPanel({ local, api: (route, body, signal) => (asked.push(route.split(' ')[0]), never(signal)) });
    while (!editor) await Bun.sleep(1);
    expect(editor.getText()).toBe('one');
    // Asked for the notes, and once that failed didn't wait on each piece of text.
    expect(asked).toEqual(['GET', 'POST']);
    while (!/retrying|will save/.test(element('status').textContent)) await Bun.sleep(1);
    expect(Object.values(local).filter((d) => d?.text).map((d) => d.text)).toEqual(['two', 'three']);
  }));

test('one unanswered draft is enough to give up on the rest, and all are kept', () =>
  hanging(10, async (never) => {
    const { sendDrafts } = await import('./src/save.js');
    const local = { ...signedIn(), ...leftBehind() };
    await openPanel({ local: signedIn(), api: () => Response.json({ notes: [] }) });
    chrome.storage.local.get = async (key) => (key ? { [key]: local[key] } : local);
    let asked = 0;
    globalThis.fetch = (url, opts) => (asked++, never(opts.signal));
    await sendDrafts();
    expect(asked).toBe(1);
    expect(Object.keys(local).filter((k) => k.startsWith('draft'))).toHaveLength(3);
  }));

test('a note made from text left behind is the one that opens', async () => {
  const local = { ...signedIn(), 'draft-0': leftBehind()['draft-0'] };
  const made = [];
  await openPanel({
    local,
    api: (route, body) => {
      if (route === 'GET /notes') return Response.json({ notes: made });
      const note = { path: 'Inbox/one.md', hash: 'h', content: 'one' };
      if (route === 'POST /notes') made.push(note);
      return Response.json(note);
    },
  });
  expect(made).toHaveLength(1);
  expect(editor.getText()).toBe('one');
  expect(element('note-name').textContent).toBe('one');
});

test("an answer cut short isn't taken for a save", async () => {
  const server = fakeServer('socks');
  const { api } = server;
  let cut = true;
  await openPanel({ local: { ...signedIn(), last: 'Trip.md' }, api: (route, body) => {
    const res = api(route, body);
    if (!route.startsWith('PUT') || !cut) return res;
    cut = false;
    return new Response('{"path":"Tr');
  } });
  editor.edit('socks, hat');
  await element('new').click();
  expect(element('status').textContent).toMatch(/retrying|will save/);
  editor.edit('socks, hat, map');
  await element('new').click();
  expect(server.text).toBe('socks, hat, map');
  expect(server.posted).toEqual([]);
});
