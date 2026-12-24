import { expect, mock, test } from 'bun:test';

// Exercise the panel's real event handlers with an in-memory editor and a fake server.
for (const name of ['theme', 'button', 'icon', 'icon-button', 'form-field', 'search', 'snackbar']) {
  mock.module('@m3e/web/' + name, () => ({}));
}
mock.module('./src/demo.js', () => ({ demoApi() {} }));
let editor;
mock.module('../web/src/editor.js', () => ({
  createEditor({ doc, onChange }) {
    return (editor = { getText: () => doc, edit(text) { doc = text; onChange(text); }, destroy() {}, focus() {},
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
  local: { async get() { return { cfg: { token: 'test', server: 'https://example.test' } }; }, async set() {} },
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
        async get(keys) { return Object.fromEntries([keys].flat().map((k) => [k, local[k]])); },
        async set(values) { Object.assign(local, structuredClone(values)); },
        async remove(key) { delete local[key]; },
      },
      session: {
        onChanged: { addListener(fn) { on.job = (job) => { session.job = job; fn({ job: { newValue: job } }); }; } },
        async get() { return { ...session }; },
        async remove(key) { delete session[key]; },
      },
    },
  };
  globalThis.fetch = async (url, opts = {}) => api(`${opts.method} ${url.replace('https://example.test/api', '')}`, opts.body && JSON.parse(opts.body));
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
