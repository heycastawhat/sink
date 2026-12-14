import { expect, mock, test } from 'bun:test';

// Exercise the panel's real event handlers with an in-memory editor and a fake server.
for (const name of ['theme', 'button', 'icon', 'icon-button', 'form-field', 'search', 'snackbar']) {
  mock.module('@m3e/web/' + name, () => ({}));
}
mock.module('./src/demo.js', () => ({ demoApi() {} }));
let editor;
mock.module('../web/src/editor.js', () => ({
  createEditor({ doc, onChange }) {
    return (editor = { getText: () => doc, edit(text) { doc = text; onChange(text); }, destroy() {}, focus() {} });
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
