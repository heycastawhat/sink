// Thin wrapper over the Sink REST API. Auth is an httpOnly cookie set at login.

export class Unauthorized extends Error {}

/** A non-2xx reply. `status` and the parsed `body` let callers handle conflicts (409 carries the current note). */
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error ?? `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function request(path, options = {}) {
  const res = await fetch(`/api${path}`, { credentials: 'same-origin', ...options });
  if (res.status === 401) throw new Unauthorized();
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, body);
  return body;
}

// The account this page is showing: another tab can sign in as someone else, and a note open here isn't theirs.
let subject;
export const setAccount = (account) => (subject = account ?? undefined);

const p = (path) => `path=${encodeURIComponent(path)}`;

const json = (method, body) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  me: () => request('/auth/me'),
  health: () => request('/health'),
  plugins: () => request('/plugins'),
  logout: () => request('/auth/logout', { method: 'POST' }),
  tokens: () => request('/auth/tokens'),
  createToken: (name) => request('/auth/tokens', json('POST', { name })),
  createCalendarToken: () => request('/auth/calendar', { method: 'POST' }),
  phoneLogin: () => request('/auth/qr', { method: 'POST' }),
  revokeToken: (id) => request(`/auth/tokens/${id}`, { method: 'DELETE' }),
  publishInfo: () => request('/publish'),
  setHandle: (handle) => request('/publish', json('PUT', { handle })),
  people: () => request('/admin/users'),
  allowPerson: (entry) => request('/admin/users/allowed', json('POST', { entry })),
  invitePerson: (name) => request('/admin/invites', json('POST', { name })),
  cancelInvite: (id) => request(`/admin/invites/${id}`, { method: 'DELETE' }),
  pushKey: () => request('/push/key'),
  pushSubscribe: (sub) => request('/push/subscribe', json('POST', sub)),
  pushUnsubscribe: (endpoint) => request('/push/unsubscribe', json('POST', { endpoint })),
  prefs: () => request('/prefs'),
  setPrefs: (changes) => request('/prefs', json('PATCH', changes)),
  disallowPerson: (entry) => request(`/admin/users/allowed?entry=${encodeURIComponent(entry)}`, { method: 'DELETE' }),

  notes: () => request('/notes'),
  searchNotes: (q) => request(`/notes?q=${encodeURIComponent(q)}&limit=100`),
  note: (path) => request(`/notes/file?${p(path)}`),
  backlinks: (path) => request(`/notes/backlinks?${p(path)}`),
  mentions: (path) => request(`/notes/mentions?${p(path)}`),
  linkMention: (path, target, start, text, baseHash) =>
    request('/notes/mentions/link', json('POST', { path, target, start, text, base_hash: baseHash })),
  saveNote: (path, content, baseHash, init = {}, extra = {}) =>
    request(`/notes/file?${p(path)}`, { ...json('PUT', { content, base_hash: baseHash, expected_subject: subject, ...extra }), ...init }),
  versions: (path) => request(`/notes/versions?${p(path)}`),
  shareOf: (path) => request(`/notes/share?${p(path)}`),
  share: (path, editable) => request('/notes/share', json('POST', { path, editable })),
  unshare: (path) => request(`/notes/share?${p(path)}`, { method: 'DELETE' }),
  version: (path, id) => request(`/notes/versions/${id}?${p(path)}`),
  createNote: (body, init) => request('/notes', { ...json('POST', { expected_subject: subject, ...body }), ...init }),
  clip: (url, folder) => request('/clip', json('POST', { url, folder })),
  noteMeta: (path, body) => request(`/notes/meta?${p(path)}`, json('PATCH', body)),
  moveNote: (from, to) => request('/notes/move', json('POST', { from, to })),
  duplicateNote: (path) => request('/notes/duplicate', json('POST', { path })),
  createFolder: (path) => request('/notes/folders', json('POST', { path })),
  trashNote: (path, baseHash) => request(`/notes/file?${p(path)}${baseHash ? `&base_hash=${baseHash}` : ''}`, { method: 'DELETE' }),
  trash: () => request('/notes/trash'),
  restoreNote: (path) => request('/notes/trash/restore', json('POST', { path })),
  deleteForever: (path) => request(`/notes/trash?${p(path)}`, { method: 'DELETE' }),
  emptyTrash: () => request('/notes/trash?all=true', { method: 'DELETE' }),
  /** Uploads a file into attachments/, or into `folder` ('' the top level) to file it there. */
  attach: (file, folder) => {
    const form = new FormData();
    form.set('file', file);
    if (folder !== undefined) form.set('folder', folder);
    return request('/notes/attachments', { method: 'POST', body: form });
  },
  fileUrl: (path) => `/api/notes/attachment?path=${encodeURIComponent(path)}`,
  thumbnailUrl: (path, version) => `/api/notes/thumbnail?path=${encodeURIComponent(path)}&v=${version}`,
  attachmentUrl: (ref) => `/api/notes/attachment?${ref.includes('/') ? 'path' : 'name'}=${encodeURIComponent(ref)}`,

  todos: (view = 'open') => request(`/todos?view=${view}`),
  addTodo: (body) => request('/todos', json('POST', { expected_subject: subject, ...body })),
  todoCount: () => request('/todos/count'),
  toggleTodo: (t, done, next) => request('/todos/toggle', json('POST', { path: t.path, line: t.line, raw: t.raw, mtime: t.mtime, done, next })),
  editTodo: (t, change) => request('/todos/edit', json('POST', { path: t.path, line: t.line, raw: t.raw, ...change })),
};
