export const fileName = (path) => path.split('/').pop().replace(/\.md$/i, '');
export const folderOf = (path) => path.split('/').slice(0, -1).join('/');

// Never half an emoji: a file name holding one can't be put in an address, so the note could be made but never saved again.
const cut = (text, length) => text.slice(0, length).replace(/[\ud800-\udbff]$/, '');

/** The new note that keeps `text` when it can't be saved to the note it's from. */
export const copyOf = (note, text) => ({ folder: folderOf(note.path), title: `${cut(fileName(note.path), 189)} (conflict)`, content: text });

/** What a new note is called: its first heading, or its first line. */
export function titleOf(text) {
  const heading = /^#\s+(.+)$/m.exec(text)?.[1];
  return cut(heading ?? cut(text.trim().split('\n')[0].replace(/^[-*+]\s+(\[.\]\s+)?|^#+\s+/g, ''), 60), 200);
}

/** Fetches JSON, giving up on a server that takes the request and never answers. An answer cut short is no answer. */
export async function fetchJson(url, opts, timeout = 60_000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const data = await res.json().catch((err) => {
    if (res.ok) throw err;
    return {};
  });
  return { res, data };
}

/**
 * Saves a note's text over the version it was read at. After a save that landed but whose answer didn't, the server has
 * text of ours (`note.sent`), not someone else's edit: that's saved over too, instead of being called a conflict.
 */
export async function putNote(api, note, text) {
  const put = (base_hash) => api(`/notes/file?path=${encodeURIComponent(note.path)}`, { method: 'PUT', body: { content: text, base_hash } });
  if (note.sent?.at(-1) !== text) note.sent = [...(note.sent ?? []), text].slice(-20);
  try {
    return await put(note.hash);
  } catch (err) {
    const now = err.status === 409 && err.body?.current;
    if (!now || !note.sent.includes(now.content)) throw err;
    return now.content === text ? now : put(now.hash);
  }
}

/** Whose drafts these are. An install from before accounts were recorded has only the server. */
export const ownerOf = (cfg) => (cfg.demo ? 'demo' : (cfg.account ?? cfg.server));

/** Stored drafts, by key. Each panel (one per window) has its own, so closing them together can't lose one. */
export async function drafts(owner) {
  return Object.entries(await chrome.storage.local.get(null)).filter(([key, d]) => key.startsWith('draft') && d?.server === owner);
}

/** Saves what a closing panel had no time to, and says if any was. A draft that can't be saved stays, for the panel to open. */
export async function sendDrafts() {
  const { cfg } = await chrome.storage.local.get('cfg');
  if (!cfg?.token || cfg.demo) return;
  const api = async (path, { method, body }) => {
    const { res, data } = await fetchJson(`${cfg.server}/api${path}`, { method, headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status, body: data });
    return data;
  };
  let sent = false;
  for (const [key, { text, ...note }] of await drafts(ownerOf(cfg))) {
    try {
      if (note.path)
        await putNote(api, note, text).catch((err) => {
          // Private now, so this token will never be let at it.
          if (err.status !== 404) throw err;
          return api('/notes', { method: 'POST', body: { ...copyOf(note, text), client_id: key } });
        });
      else {
        const made = await api('/notes', { method: 'POST', body: { folder: cfg.folder, title: titleOf(text), content: text, client_id: note.id } });
        // Made by an earlier try, with what was written by then.
        if ((made.content ?? text) !== text) await putNote(api, { path: made.path, hash: made.hash }, text);
        await chrome.storage.local.set({ last: made.path });
      }
      await chrome.storage.local.remove(key);
      sent = true;
    } catch (err) {
      // The rest would each wait as long.
      if (err.name === 'TimeoutError') break;
    }
  }
  return sent;
}
