import { expect, mock, test } from 'bun:test';

mock.module('@mozilla/readability', () => ({ Readability: class {} }));

test('a save, a clip and a todo in the demo at the same moment are all kept', async () => {
  const local = {};
  let last = Promise.resolve();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_, fn) => (last = last.then(fn, fn)) } });
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return structuredClone({ [key]: local[key] }); },
        async set(values) { Object.assign(local, structuredClone(values)); },
      },
    },
  };
  const { demoApi } = await import('./src/demo.js?real');
  const note = await demoApi('/notes/file?path=Welcome.md');
  await Promise.all([
    demoApi('/notes/file?path=Welcome.md', { method: 'PUT', body: { content: 'typed', base_hash: note.hash } }),
    demoApi('/notes', { method: 'POST', body: { folder: 'Inbox', title: 'Clip', content: 'clipped' } }),
    demoApi('/todos', { method: 'POST', body: { text: 'feed the cat', natural: true } }),
  ]);
  const { files } = local.demo;
  expect(files['Welcome.md'].content).toBe('typed');
  expect(files['Inbox/Clip.md'].content).toBe('clipped');
  expect(files['Todo.md'].content).toContain('feed the cat');
});
