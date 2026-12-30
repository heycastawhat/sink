import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const migrations: string[] = [
  `
  CREATE TABLE captures (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    client_id TEXT UNIQUE,
    source TEXT NOT NULL,
    app_package TEXT,
    image_path TEXT NOT NULL,
    thumb_path TEXT NOT NULL,
    mime TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    note_text TEXT,
    ocr_text TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    kind TEXT,
    title TEXT,
    summary TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    entities TEXT NOT NULL DEFAULT '{}',
    model TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    reviewed_at INTEGER,
    archived_at INTEGER,
    deleted_at INTEGER
  );
  CREATE INDEX captures_created ON captures(created_at DESC);
  CREATE INDEX captures_kind ON captures(kind);

  CREATE TABLE actions (
    id TEXT PRIMARY KEY,
    capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    label TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'suggested',
    due_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX actions_capture ON actions(capture_id);

  CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE capture_collections (
    capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    PRIMARY KEY (capture_id, collection_id)
  );

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    run_after INTEGER NOT NULL,
    last_error TEXT
  );
  CREATE INDEX jobs_due ON jobs(run_after);

  CREATE TABLE tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE VIRTUAL TABLE captures_fts USING fts5(
    title, summary, note_text, ocr_text, tags,
    content='captures', content_rowid='rowid',
    tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER captures_ai AFTER INSERT ON captures BEGIN
    INSERT INTO captures_fts(rowid, title, summary, note_text, ocr_text, tags)
    VALUES (new.rowid, new.title, new.summary, new.note_text, new.ocr_text, new.tags);
  END;
  CREATE TRIGGER captures_ad AFTER DELETE ON captures BEGIN
    INSERT INTO captures_fts(captures_fts, rowid, title, summary, note_text, ocr_text, tags)
    VALUES ('delete', old.rowid, old.title, old.summary, old.note_text, old.ocr_text, old.tags);
  END;
  CREATE TRIGGER captures_au AFTER UPDATE OF title, summary, note_text, ocr_text, tags ON captures BEGIN
    INSERT INTO captures_fts(captures_fts, rowid, title, summary, note_text, ocr_text, tags)
    VALUES ('delete', old.rowid, old.title, old.summary, old.note_text, old.ocr_text, old.tags);
    INSERT INTO captures_fts(rowid, title, summary, note_text, ocr_text, tags)
    VALUES (new.rowid, new.title, new.summary, new.note_text, new.ocr_text, new.tags);
  END;
  `,
  // Same screenshot arriving twice (auto-import + share with a note) merges into one capture.
  `
  ALTER TABLE captures ADD COLUMN sha256 TEXT;
  CREATE INDEX captures_sha256 ON captures(sha256);
  `,
  // authentik replaced the shared password; tokens remember which account they belong to.
  `
  ALTER TABLE tokens ADD COLUMN subject TEXT;
  DELETE FROM tokens;
  `,
  // Semantic search: one embedding per capture, tagged with the model that made it.
  `
  CREATE TABLE capture_vectors (
    capture_id TEXT PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    vec BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // Assistant captures know which page they came from.
  `
  ALTER TABLE captures ADD COLUMN source_url TEXT;
  `,
  // Price watch: opt-in per product capture, checked on a timer, history kept for the detail view.
  `
  CREATE TABLE price_watches (
    capture_id TEXT PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    currency TEXT,
    first_price REAL,
    last_price REAL,
    lowest_price REAL,
    last_checked_at INTEGER,
    next_check_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX price_watches_due ON price_watches(next_check_at);
  CREATE TABLE price_points (
    capture_id TEXT NOT NULL REFERENCES captures(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    price REAL NOT NULL
  );
  CREATE INDEX price_points_capture ON price_points(capture_id, at);
  `,
  // OAuth for MCP connectors: registered clients and refresh tokens (revoking the access token drops its refresh).
  `
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    secret_hash TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE oauth_refresh (
    token_hash TEXT PRIMARY KEY,
    token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  `,
  // Captures without a screenshot (notes and links saved by assistants): image columns become optional.
  // SQLite can't drop NOT NULL in place, so rebuild the table, keeping rowids for the FTS index.
  `
  CREATE TABLE captures_new (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    client_id TEXT UNIQUE,
    source TEXT NOT NULL,
    app_package TEXT,
    image_path TEXT,
    thumb_path TEXT,
    mime TEXT,
    width INTEGER,
    height INTEGER,
    note_text TEXT,
    ocr_text TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    kind TEXT,
    title TEXT,
    summary TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    entities TEXT NOT NULL DEFAULT '{}',
    model TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    reviewed_at INTEGER,
    archived_at INTEGER,
    deleted_at INTEGER,
    sha256 TEXT,
    source_url TEXT
  );
  INSERT INTO captures_new (rowid, id, created_at, updated_at, client_id, source, app_package, image_path, thumb_path,
    mime, width, height, note_text, ocr_text, status, error, kind, title, summary, tags, entities, model, pinned,
    reviewed_at, archived_at, deleted_at, sha256, source_url)
  SELECT rowid, id, created_at, updated_at, client_id, source, app_package, image_path, thumb_path,
    mime, width, height, note_text, ocr_text, status, error, kind, title, summary, tags, entities, model, pinned,
    reviewed_at, archived_at, deleted_at, sha256, source_url FROM captures;
  DROP TABLE captures;
  ALTER TABLE captures_new RENAME TO captures;
  CREATE INDEX captures_created ON captures(created_at DESC);
  CREATE INDEX captures_kind ON captures(kind);
  CREATE INDEX captures_sha256 ON captures(sha256);
  CREATE TRIGGER captures_ai AFTER INSERT ON captures BEGIN
    INSERT INTO captures_fts(rowid, title, summary, note_text, ocr_text, tags)
    VALUES (new.rowid, new.title, new.summary, new.note_text, new.ocr_text, new.tags);
  END;
  CREATE TRIGGER captures_ad AFTER DELETE ON captures BEGIN
    INSERT INTO captures_fts(captures_fts, rowid, title, summary, note_text, ocr_text, tags)
    VALUES ('delete', old.rowid, old.title, old.summary, old.note_text, old.ocr_text, old.tags);
  END;
  CREATE TRIGGER captures_au AFTER UPDATE OF title, summary, note_text, ocr_text, tags ON captures BEGIN
    INSERT INTO captures_fts(captures_fts, rowid, title, summary, note_text, ocr_text, tags)
    VALUES ('delete', old.rowid, old.title, old.summary, old.note_text, old.ocr_text, old.tags);
    INSERT INTO captures_fts(rowid, title, summary, note_text, ocr_text, tags)
    VALUES (new.rowid, new.title, new.summary, new.note_text, new.ocr_text, new.tags);
  END;
  `,
  // Notes: an index of the markdown vault (the files on the NAS are the truth), and captures promoted into it.
  `
  CREATE TABLE notes (
    path TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    body TEXT NOT NULL,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    indexed_at INTEGER NOT NULL
  );
  CREATE INDEX notes_mtime ON notes(mtime DESC);
  CREATE VIRTUAL TABLE notes_fts USING fts5(
    path, title, body, tags,
    content='notes', content_rowid='rowid',
    tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, path, title, body, tags) VALUES (new.rowid, new.path, new.title, new.body, new.tags);
  END;
  CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, path, title, body, tags) VALUES ('delete', old.rowid, old.path, old.title, old.body, old.tags);
  END;
  CREATE TRIGGER notes_au AFTER UPDATE OF path, title, body, tags ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, path, title, body, tags) VALUES ('delete', old.rowid, old.path, old.title, old.body, old.tags);
    INSERT INTO notes_fts(rowid, path, title, body, tags) VALUES (new.rowid, new.path, new.title, new.body, new.tags);
  END;
  ALTER TABLE captures ADD COLUMN note_path TEXT;
  `,
  // Todos: checkbox lines found in notes, re-read whenever their note is indexed. Moves and deletes follow the note.
  `
  CREATE TABLE todos (
    path TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE ON UPDATE CASCADE,
    line INTEGER NOT NULL,
    raw TEXT NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    due TEXT,
    remind_at INTEGER,
    done_on TEXT,
    PRIMARY KEY (path, line)
  );
  CREATE INDEX todos_open ON todos(status, due);
  `,
  // Keep-style pin and card colour, read from frontmatter. mtime 0 makes the next scan re-read every note.
  `
  ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE notes ADD COLUMN color TEXT;
  UPDATE notes SET mtime = 0;
  `,
  // Emails already filed, so a failed move out of the inbox can't file them twice after a restart.
  `
  CREATE TABLE email_seen (message_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `,
  // Sink is notes only now: the screenshot inbox (captures, AI actions, collections, price watch, embeddings) goes.
  `
  DROP TABLE IF EXISTS price_points;
  DROP TABLE IF EXISTS price_watches;
  DROP TABLE IF EXISTS capture_vectors;
  DROP TABLE IF EXISTS capture_collections;
  DROP TABLE IF EXISTS collections;
  DROP TABLE IF EXISTS actions;
  DROP TABLE IF EXISTS jobs;
  DROP TRIGGER IF EXISTS captures_ai;
  DROP TRIGGER IF EXISTS captures_ad;
  DROP TRIGGER IF EXISTS captures_au;
  DROP TABLE IF EXISTS captures_fts;
  DROP TABLE IF EXISTS captures;
  `,
  // What a token may do: "full" (browsers, the phone) or "mcp" (AI assistants: notes and todos only, never other tokens).
  `
  ALTER TABLE tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'full';
  UPDATE tokens SET scope = 'mcp' WHERE name LIKE '% (MCP)';
  `,
  // What Sink moved to .trash/ and when, so the trash can be listed, restored and emptied after a while.
  // Paths are inside .trash/; anything put there by Obsidian or by hand has no row and is never purged.
  `
  CREATE TABLE trash (path TEXT PRIMARY KEY, original TEXT NOT NULL, at INTEGER NOT NULL);
  `,
  // Links between notes, for backlinks: one row per line that links somewhere, frontmatter included. `target` is the
  // link as written, normalised (lower case, no .md or #heading). mtime 0 re-reads every note to fill it.
  `
  CREATE TABLE links (
    src TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE ON UPDATE CASCADE,
    target TEXT NOT NULL,
    line TEXT NOT NULL
  );
  CREATE INDEX links_target ON links(target);
  CREATE INDEX links_src ON links(src);
  UPDATE notes SET mtime = 0;
  `,
  // Version history: a note's text as it was before Sink overwrote it, at most one per note every few minutes.
  // Lives here (the data dir), not in the vault, so Obsidian and sync tools never see it.
  `
  CREATE TABLE versions (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL REFERENCES notes(path) ON DELETE CASCADE ON UPDATE CASCADE,
    at INTEGER NOT NULL,
    content TEXT NOT NULL
  );
  CREATE INDEX versions_path ON versions(path, at DESC);
  `,
  // Versions outlive their index row: a note in the trash (or briefly missing on a flaky share) keeps its history,
  // and a save never fails on it. Moves update the path; the trash purge drops versions of notes long gone.
  `
  CREATE TABLE versions_new (id INTEGER PRIMARY KEY, path TEXT NOT NULL, at INTEGER NOT NULL, content TEXT NOT NULL);
  INSERT INTO versions_new SELECT id, path, at, content FROM versions;
  DROP TABLE versions;
  ALTER TABLE versions_new RENAME TO versions;
  CREATE INDEX versions_path ON versions(path, at DESC);
  `,
  // OAuth access tokens expire (an hour; refresh gets a new one). Null: until revoked (devices, hand-made tokens).
  `
  ALTER TABLE tokens ADD COLUMN expires_at INTEGER;
  `,
  // Share links (routes/share.ts): one per shared note, by a random id. Not tied to the notes row, so a share
  // survives the note going to the trash and back; moves update the path.
  `
  CREATE TABLE shares (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
  `,
  // Tasks priority (0 highest .. 3 none .. 5 lowest) and start/scheduled dates. mtime 0 re-reads every note.
  `
  ALTER TABLE todos ADD COLUMN priority INTEGER NOT NULL DEFAULT 3;
  ALTER TABLE todos ADD COLUMN start TEXT;
  ALTER TABLE todos ADD COLUMN scheduled TEXT;
  UPDATE notes SET mtime = 0;
  `,
  // Share links can let anyone with the link edit the note's text; the last such edit remembers the name they gave.
  `
  ALTER TABLE shares ADD COLUMN editable INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE shares ADD COLUMN edited_by TEXT;
  ALTER TABLE shares ADD COLUMN edited_at INTEGER;
  `,
  // Accounts (users.ts). dir '' is the owner, who keeps the main vault: whoever already has tokens, else the first
  // to sign in. Tokens from before subjects were recorded are the owner's.
  `
  CREATE TABLE users (subject TEXT PRIMARY KEY, dir TEXT NOT NULL, created_at INTEGER NOT NULL);
  INSERT INTO users SELECT COALESCE(subject, ''), '', created_at FROM tokens ORDER BY subject IS NULL, created_at LIMIT 1;
  UPDATE tokens SET subject = (SELECT subject FROM users) WHERE subject IS NULL;
  `,
  // Who may sign in, managed in Settings on top of SINK_OIDC_ALLOWED_USERS; and who each account is, from their
  // last sign-in, to show there and to sign them out when their entry goes.
  `
  CREATE TABLE allowed_users (entry TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
  ALTER TABLE users ADD COLUMN email TEXT;
  ALTER TABLE users ADD COLUMN username TEXT;
  ALTER TABLE users ADD COLUMN seen_at INTEGER;
  `,
  // Passkeys (passkeys.ts) for people without an account at the sign-in provider, and the invites that make them.
  // An invite's id is the hash of the secret in its link.
  `
  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE invites (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  `,
  // Public pages (routes/publish.ts): notes with `publish: true`, at /public/<handle>; search engines only see the
  // ones with `searchable: true`. mtime 0 re-reads every note.
  `
  ALTER TABLE notes ADD COLUMN publish INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE notes ADD COLUMN searchable INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN handle TEXT;
  CREATE UNIQUE INDEX users_handle ON users(handle);
  UPDATE notes SET mtime = 0;
  `,
  // Web Push (push.ts): each account's browsers that turned reminders on, and the reminders already sent (by todo
  // and time, so a rescan or restart doesn't send one twice). The server's VAPID key pair lives in the main DB.
  `
  CREATE TABLE push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE TABLE push_sent (key TEXT PRIMARY KEY, remind_at INTEGER NOT NULL);
  CREATE TABLE vapid (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_jwk TEXT NOT NULL);
  `,
  // Per-account settings that follow you between browsers (prefs.ts), e.g. the web app's layout.
  `
  CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // Text read out of PDFs and images (extract.ts), so search finds the notes that embed them. Kept by path and
  // redone only when size or mtime change. `name` and `lpath` are lower case, to match links.target.
  `
  CREATE TABLE attachment_text (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    lpath TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE attachment_fts USING fts5(
    text, content='attachment_text', content_rowid='rowid',
    tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER attachment_text_ai AFTER INSERT ON attachment_text BEGIN
    INSERT INTO attachment_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER attachment_text_ad AFTER DELETE ON attachment_text BEGIN
    INSERT INTO attachment_fts(attachment_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER attachment_text_au AFTER UPDATE OF text ON attachment_text BEGIN
    INSERT INTO attachment_fts(attachment_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO attachment_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  `,
  // Plain checkboxes outside Todo.md are no longer todos (listed in todos.ts); mtime 0 re-reads every note.
  `
  UPDATE notes SET mtime = 0;
  `,
  // Private notes (`private: true`), hidden from assistants' and the extension's tokens. mtime 0 re-reads every note.
  `
  ALTER TABLE notes ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
  UPDATE notes SET mtime = 0;
  `,
  // Images pasted into a note through its editable share link: the only new embeds a visitor's edit may add.
  `
  CREATE TABLE share_uploads (share_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (share_id, name));
  `,
  // Live editing's Yjs document for each note that has been open, as of the file with the hash (see live.ts).
  `
  CREATE TABLE live_docs (path TEXT PRIMARY KEY, guid TEXT NOT NULL, state BLOB NOT NULL, hash TEXT NOT NULL, updated_at INTEGER NOT NULL);
  `,
  // Every open checkbox in every note is a todo again, not just Todo.md's and dated ones (see todos.ts); mtime 0 re-reads every note.
  `
  UPDATE notes SET mtime = 0;
  `,
  // Re-parse todo text without block ids and skip checkboxes inside indented code.
  `
  UPDATE notes SET mtime = 0;
  `,
  // What clients that retry (the web app's outbox) already got through, by the id they gave it.
  `
  CREATE TABLE sent_once (
    id TEXT PRIMARY KEY,
    response TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  `,
  // When a note with history was first found gone without going through the trash (see Vault.purgeTrash).
  `
  CREATE TABLE missing (path TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `,
  // Notes are read differently now: images embedded by path are links, and code can't open a comment or a fence.
  `
  UPDATE notes SET mtime = 0;
  `,
  // Link targets and file names are kept with accents composed now. Only what holds a separate accent is re-read:
  // reading every picture's text again would take hours.
  `
  UPDATE notes SET mtime = 0 WHERE path IN (SELECT src FROM links WHERE target GLOB '*[\u0300-\u036f\u1100-\u11ff\u3099\u309a]*');
  DELETE FROM attachment_text WHERE lpath GLOB '*[\u0300-\u036f\u1100-\u11ff\u3099\u309a]*';
  `,
  // What private notes embedded, kept when they go: their files stay, and mustn't turn up for assistants.
  `
  CREATE TABLE private_files (target TEXT PRIMARY KEY);
  CREATE TRIGGER notes_private_gone BEFORE DELETE ON notes WHEN old.private = 1 BEGIN
    INSERT OR IGNORE INTO private_files SELECT target FROM links WHERE src = old.path;
  END;
  `,
  // Share links edit a document of their own (just the body), kept beside the note's so it's the same one next time.
  `
  ALTER TABLE live_docs ADD COLUMN body_guid TEXT;
  ALTER TABLE live_docs ADD COLUMN body_state BLOB;
  `,
  // Where notes that were at `old` are now, for apps that still know them by it (Vault.movedTo).
  `
  CREATE TABLE moves (old TEXT PRIMARY KEY, path TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX moves_path ON moves(path);
  `,
  // This server's own id (the main database's; other accounts' go unused), so a client can tell it's the same server.
  `
  CREATE TABLE server (id TEXT NOT NULL);
  INSERT INTO server VALUES (lower(hex(randomblob(16))));
  `,
  // Refresh tokens already swapped for new ones, by the connection (`family`) they belong to (see oauth.ts).
  `
  ALTER TABLE oauth_refresh ADD COLUMN family TEXT;
  UPDATE oauth_refresh SET family = token_id;
  CREATE TABLE oauth_used (token_hash TEXT PRIMARY KEY, family TEXT NOT NULL, client_id TEXT NOT NULL, used_at INTEGER NOT NULL);
  CREATE INDEX oauth_used_family ON oauth_used(family);
  `,
  // Tag lists over several lines or with a comment after them are read right now, todos with only a scheduled date
  // remind too, and times skipped by daylight saving moved; mtime 0 re-reads every note.
  `
  UPDATE notes SET mtime = 0;
  `,
  // What a live note's two documents (the note's and its share link's) took in since the file was last written.
  `
  CREATE TABLE live_updates (id INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT NOT NULL, state BLOB, body_state BLOB);
  CREATE INDEX live_updates_guid ON live_updates (guid);
  `,
  // How much of the start of a live note its share link doesn't show (its properties, also while their block is broken).
  `
  ALTER TABLE live_docs ADD COLUMN hidden INTEGER;
  `,
  // Web sessions used to last until revoked. These are the names browsers sign in with; one called anything else gets
  // its end the next time its cookie is used (auth.ts).
  `
  UPDATE tokens SET expires_at = (unixepoch() + 90 * 86400) * 1000
    WHERE scope = 'full' AND expires_at IS NULL AND name IN ('Web', 'Phone browser');
  `,
];

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL;");
  // Every commit reaches the disk: live editing counts on what it kept being there after a power cut.
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");

  // Foreign keys stay off while migrating so a table rebuild doesn't cascade-delete its children.
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  for (let i = version; i < migrations.length; i++) {
    db.transaction(() => {
      db.exec(migrations[i]!);
      if (db.query("PRAGMA foreign_key_check").all().length) throw new Error(`migration ${i + 1} broke foreign keys`);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    })();
  }
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

export const now = () => Date.now();
export const newId = () => Bun.randomUUIDv7();
