// Todos and new notes the server hasn't got yet, kept per account in this browser until it does. Edits to notes that
// exist aren't here: their unsaved drafts (notes.js) already hold them. (One a second tab would write over goes here,
// as a conflict copy.)

const PREFIX = 'sink:outbox:';
const keyOf = (owner, id) => PREFIX + JSON.stringify([owner, id]);

export const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** Browser storage entries under `prefix` + JSON.stringify([owner, name]), as [name, value]. */
export function ownEntries(storage, prefix, owner) {
  const found = [];
  if (owner == null) return found;
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key.startsWith(prefix)) continue;
      try {
        const [of, name] = JSON.parse(key.slice(prefix.length));
        if (of === owner) found.push([name, JSON.parse(storage.getItem(key))]);
      } catch {}
    }
  } catch {}
  return found;
}

const changed = () => document.dispatchEvent(new CustomEvent('sink:outbox'));

/** Everything waiting, oldest first, as { id, kind: 'todo' | 'note', at, ... }. */
export const waiting = (owner) =>
  ownEntries(localStorage, PREFIX, owner)
    .map(([id, item]) => ({ ...item, id }))
    .sort((a, b) => a.at - b.at);

/** Throws if the browser won't store it: the caller still has the text on screen. */
export function queue(owner, id, item) {
  localStorage.setItem(keyOf(owner, id), JSON.stringify({ ...item, at: Date.now() }));
  changed();
}

/** `sent`: only if it's still this one, not a newer version queued while it was on its way. */
export function unqueue(owner, id, sent) {
  try {
    const raw = localStorage.getItem(keyOf(owner, id));
    if (raw == null || (sent && JSON.parse(raw).at !== sent.at)) return;
    localStorage.removeItem(keyOf(owner, id));
    changed();
  } catch {}
}
