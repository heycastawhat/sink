# Working on Sink

Notes for coding agents (and people) picking this repo up. `README.md` is the user-facing overview and `PLAN.md`
the original design; this file is how the code fits together today and how to change it safely.

## What it is

A self-hosted notes app: a Keep-style grid of markdown notes that open fullscreen in an Obsidian-style live-preview
editor, plus todos (Obsidian Tasks syntax), Excalidraw boards, folders, backlinks, version history, share links,
templates, a Google Keep importer, email in, an MCP server for AI assistants, and plugins. Each account has its own vault (`users.ts`); the owner's is the configured one. The
vault is a folder of plain `.md` files (Obsidian-compatible); SQLite only holds an index and app state, so losing the
database loses nothing a rescan can't rebuild.

## Layout

| Path | What |
|------|------|
| `server/` | Bun + Hono + `bun:sqlite`, TypeScript. Serves the API and the built web app. |
| `web/` | Vite + `@m3e/web` (Material 3 Expressive web components) + CodeMirror 6. Plain JS, no framework. |
| `android/` | Kotlin + Jetpack Compose (Material 3 Expressive). The note editor is the web editor in a WebView. |
| `obsidian/` | Obsidian plugin that syncs a local vault with the server over the API (Bun build, TypeScript, `bun test` against an in-process server). See `obsidian/README.md`. |
| `extension/` | Chrome extension (Manifest V3, plain JS, Bun build): a side panel hosting `web/src/editor.js` for quick notes and todos, plus a clipper that sends the page's HTML to `/api/clip`. See `extension/README.md`. |
| `e2e/` | Playwright browser tests (`playwright-core` under `bun test`) against a real server with a scratch vault; `.github/workflows/e2e.yml`. See `e2e/README.md`. |
| `docs/plugins.md`, `examples/plugins/` | Plugin API and an example plugin. |
| `.github/workflows/` | `ci.yml` (server tests + web build), `docker.yml` (GHCR image), `android.yml` (APK; releases on `v*` tags). |

### Server (`server/src/`)

- `index.ts` startup and config checks (fail closed: no sign-in allowlist, no public URL, email without
  `SINK_IMAP_AUTHSERV_ID` all refuse to start). `config.ts` env vars.
- `app.ts` wires everything: security headers (CORP same-origin except the logo files), `/api` (auth required;
  assistant and extension tokens only reach the routes in `LIMITED_ROUTES`, so add a new route there if they need it),
  `/api/public` (share links), `/mcp`, OAuth, static web app with SPA fallback and cache headers (pages `no-cache`,
  hashed `/assets` immutable).
- `notes.ts` **the vault**: path cleaning and realpath containment (`cleanPath`, `Vault.abs`), scan/index, write with
  hash-based conflict detection (409 returns the current file), atomic writes, move (with link rewriting, case-only
  renames on case-insensitive shares; old paths are kept in `moves`, so a 404 on one carries `moved_to`), trash/restore, links index + backlinks, version history snapshots, export walk.
  Emits `VaultEvent`s. PDFs outside `attachments/` are "documents" (`isDocument`): listed as `files` beside the notes
  (with the start of their extracted text, and a first-page JPEG from `pdftoppm` at `/api/notes/thumbnail` for their cards), searched, trashed and restored like notes, and announced as `file.changed`.
- `routes/publish.ts` public pages: an account's `handle` (users table) and its notes with `publish: true` (indexed
  in `notes.publish`) at `/api/public/pages/<handle>`; `web/public.html` + `public.js` render `/public/…`.
- `db.ts` migrations (append only; `user_version`). `routes/notes.ts` notes/attachments/trash/versions/backlinks/export
  routes. `routes/share.ts` share links. `routes/events.ts` live change stream (SSE). `live.ts` live co-editing: one
  `Room` per open note holds a Yjs document; clients sync theirs with it over a WebSocket (signed in at `/api/live`,
  share links at `/api/public/share/<id>/live`; Bun.serve's `websocket` handlers are `liveSocket`), and it writes the
  file a second after typing stops (every ten seconds if it doesn't) with the usual hash check. The document's state is kept in `live_docs` with the hash
  of the file it matches, so after a restart clients sync into the same document instead of duplicating text. Outside
  edits (scan, REST, another device) are made as an edit on the document as of the room's last write and merged in,
  never a conflict. Share clients get a body-only document bridged to the full one both ways; their changes are checked
  and undone if refused. `todos.ts` todo parsing and
  routes. `auth.ts` tokens (scopes `full`/`mcp`, optional expiry; web sessions end 90 days after their last use), cookie + bearer, CSRF origin check. `oidc.ts`
  sign-in (`client=web|android|obsidian|extension`; the apps get a hand-back code redirected to their own scheme, or for the
  browser extension to `/api/auth/extension` on the server, swapped with a PKCE verifier at `/oidc/exchange`; the extension's token has
  the `extension` scope, limited like an assistant's); or a signed-in browser shows a one-time `/?login=` QR code from Settings, which the app scans (its own CameraX + ZXing scanner, `QrScanner.kt`; the app has no Google Play services dependency, keep it that way) or a phone's browser opens, swapped at `/qr/exchange`). `oauth.ts` OAuth for MCP connectors (dynamic registration, PKCE, refresh rotation). `mcp.ts` MCP tools
  (all go through the REST API as the caller). `email.ts`/`html.ts` IMAP ingest. `plugins.ts` + `builtin/` plugin
  host (daily notes, webhooks). `users.ts` accounts: the owner keeps `SINK_NOTES_DIR` + the main DB (email in,
  plugins); other accounts get a vault + DB under `SINK_USERS_DIR`. `app.ts` builds each account's `/api` routes
  per vault; tokens, OAuth, `users` and `allowed_users` (who
  may sign in, added by the owner in Settings → People; `routes/admin.ts`) live in the main DB. `passkeys.ts`
  passkey sign-in (`@simplewebauthn/server`) for invited people without a provider account; they're allowed as
  `sub:passkey:…`. The web sign-in screen also handles `?invite=` links and the Android app's `?client=android` sign-in. `push.ts` todo reminders
  for browsers over Web Push (dependency-free; VAPID keys in the main DB, subscriptions and sent reminders in each
  account's DB, a 30s tick in `index.ts`). `extract.ts` text of PDF/image attachments (`pdftotext`, `tesseract`, skipped when
  absent); the Vault fills `attachment_text` after each scan/upload in the background, and search adds notes that
  `![[embed]]` a matching file (via the links table). `ratelimit.ts`, `zip.ts`, `backup.ts`, `time.ts`.

### Web (`web/src/`)

- `layout.js` the wide-screen layout (Classic, Keep, Split, Tabs), an account setting (`/api/prefs`, `prefs.ts`) picked
  in Settings or on first sign-in; sets `data-layout` and `.desk` on `#app`, the top bar, Tabs' tabs and details panel.
  Below 1024px it's always Classic (the phone layout). Layout CSS is the last section of `style.css`.
- `main.js` shell: routing (hash routes `#/notes/<folder>`, `#/n/<path>`, `#/todos`, `#/trash`, `#/settings`),
  settings page, New menu, keyboard shortcuts (Cmd/Ctrl+K switcher, `n`, `/`).
- `viewport.js` keeps the app in its window on iPads: sized to what's visible above a keyboard, and scrolls Safari
  would pan the whole page with go to the pane under them instead.
- `notes.js` grid, cards (formatted excerpts), Recent row, folders/tree/tags sidebar, search (`#tag` filters
  locally), note screen (editor, autosave, conflicts, history, share, archive, backlinks), todos, trash, live changes.
- `outbox.js` todos and new notes the server hasn't got yet (localStorage, per account); `replayOutbox` in `notes.js`
  sends them, plus unsaved drafts of notes no tab has open. A Web Lock per open note (`holdNote`) keeps drafts away from
  the outbox while a live document may still send the same edits; without it they'd land twice. What it creates carries a
  `client_id`, which the server (`once.ts`) answers once. Settings → Sync and conflicts lists what's waiting and merges
  conflict copies.
- `errata.js` developer notes about Sink sent to an [Errata](https://github.com/ingoau/errata) server: a per-browser switch
  in Settings → Developer, Alt+Shift+F. The SDK (`errata-sdk`, installed from git and pinned in `bun.lock`) loads only
  once it's on, and the CSP lets the app (not shared or public pages) reach only `SINK_ERRATA_URL`. Note paths stay out of what everyone in the Errata project sees.
- `editor.js` CodeMirror live preview (headings, tasks, callouts, tables, wikilinks, images, plugin code blocks,
  properties widget, slash commands incl. `/table`, `/template`, table editing in `table-edit.js` (Tab/Enter between
  cells with padded columns, a row/column toolbar, Enter after `| a | b |` or a spreadsheet paste makes a table), `![[Note]]`/`![[Note#Heading]]` embeds as nested read-only
  editors via `opts.loadEmbed`: depth 2, never a note above itself; share links get the name only, public pages
  only published notes). Must keep `root: document` (the page lives in
  `<m3e-theme>`'s shadow root; without it the caret desyncs).
- `links-parser.js` wraps two of the markdown parser's own steps, which took quadratic time in a paragraph of many links.
- `live.js` the client side of `live.ts`: a Yjs copy kept in step with the editor (its own small binding: remote
  changes aren't undoable, so Ctrl+Z only undoes your own typing), other people's cursors as Yjs relative positions
  drawn on layers, and the socket. Edits made while disconnected stay in the copy and sync on reconnect; on the first
  sync, anything typed before it is diffed and put back on top. `notes.js` hands saving to it while it's connected; the
  extension's editor still saves over REST, and its saves are merged into an open room.
- `dialogs.js` native `<dialog>` helpers (text prompt, folder picker, version history, share, list picker).
- `util.js` shared `esc`, `folderOf`, `inlineHtml`, `tableCells`. Always `esc()` before putting text in HTML.
- `board.js` Excalidraw (Obsidian plugin file format). `backlinks.js` (linked and unlinked mentions), `templates.js`, `keep-import.js`
  (zip read in the browser with `DecompressionStream`), `notion-import.js` (reuses its zip reader), `plugin-api.js` +
  `plugins/`.
- Extra entry pages: `editor.html` + `embed-editor.js` (the Android WebView editor; talks over `window.SinkBridge`),
  `share.html` + `share.js` (shared note, live through `live.js`; editable shares ask a name; falls back to autosave
  and polling if live editing isn't available).

### Android (`android/app/src/main/java/nz/joshp/sink/`)

- `data/` API client (`Api.kt`, `Notes.kt`), offline store and save queue (`NoteStore`, `NoteSaver`,
  `NoteSyncWorker`), live changes (`Live.kt`), settings, updates.
- `ui/` screens: `MainActivity.kt` (nav + floating tab toolbar), `NotesScreen.kt` (grid laid out bottom-up, cards),
  `NoteScreen.kt` (WebView editor host, bottom toolbar, history/share/archive), `TodosScreen.kt`, `SettingsScreen.kt`,
  `Recent.kt`, `Folders.kt`, `History.kt`, `Share.kt`, `NewMenu.kt`, `Common.kt` (`toolbarClearance()`).
- `capture/` ways in from outside the app: `Capture.kt` builds the intents (`MainActivity.EXTRA_NEW_NOTE` / `EXTRA_NEW_TODO`),
  `CaptureTileService.kt` is the two Quick Settings tiles, `CaptureWidget.kt` the home-screen widget (plain `RemoteViews`,
  `res/layout/widget_capture.xml`; colours in `values*/widget_colors.xml`, Material You on API 31+). `SharedFiles.kt` handles
  shares. A new entry point needs its own `PendingIntent` request code (see `Capture.pending`).
- `ui/ErrataNote.kt` developer notes about Sink, as `errata.js` on the web: switched on in Settings → Developer, then from
  the menus or Alt+Shift+F. The SDK comes from JitPack at the commit in `libs.versions.toml`; keep it the same as the web's.
- The editor page is the web `editor.html` bundled into the APK (`web/dist` is copied in at build time). Boards open
  in the same page (`sink.load({ board: true })` mounts `board.js`); there's no image tool on the phone yet.
  `shouldInterceptRequest` serves `https://sink.server/` (plugin files only, with the token) and
  `https://sink.attachment/` (cached images). Don't widen that proxy; pass data in through `window.sink.*` instead.
- Live editing on the phone: the page runs `live.js`, but its socket is `LiveSocket.kt` (OkHttp, the app's token, so
  it works with a LAN `http://` server and the token stays out of the page), bridged as `SinkBridge.liveOpen/liveSend`
  and `sink.live.*`. While `Editing.liveMode`, nothing in `NoteScreen` saves over REST (an edit must never reach the
  server both ways, or it lands twice). It's on only if the note loaded from the server with nothing in the offline
  queue; leaving or pausing offline with unsynced typing ends it (`exitLive`) and the text goes to the queue as before.

## Commands

```bash
cd server && bun install && bun test            # 60+ tests; bunx tsc --noEmit -p . to typecheck
cd web && bun install && bun run build          # builds web/dist (the server serves it)
cd web && bun run dev                           # Vite on :5173, proxies /api to :8787
cd obsidian && bun install && bun test && bun run typecheck && bun run build   # plugin; its tests import ../server/src, so bun install there first
cd e2e && bun install && bunx playwright-core install --with-deps chromium && bun run test   # browser tests; build web/ first
# Android: build on CI, not locally (see below). gh workflow run android.yml --ref main
```

Run a dev server against a scratch vault: set `SINK_DATA_DIR`, `SINK_NOTES_DIR`, `SINK_WEB_DIR=<repo>/web/dist`,
`SINK_PORT`, `SINK_PUBLIC_URLS=http://localhost:<port>`, `SINK_OIDC_ISSUER`/`SINK_OIDC_CLIENT_ID` (any values) and
`SINK_OIDC_ALLOW_ANY_USER=true`, then `bun src/index.ts` in `server/`. Mint a token with `Auth.issueToken` from a
small script against that data dir to call the API or set the `sink_session` cookie. Web UI checks were done with
`playwright-core` driving system Chrome (headless needs `Document.prototype.hasFocus = () => true` for CodeMirror).

## Conventions

- Match the surrounding code: comments explain *why* (often a sentence or two above a block), names are plain,
  no framework on the web side. Android mirrors web behaviour; when changing one, check the other
  (card excerpts, Recent row, `#tag` search, folder filtering, history, share).
- Every server change gets a test in `server/src/*.test.ts` (Hono `app.request` against an in-memory DB and a temp
  vault). Migrations are append-only.
- Never write to a note without its last-seen hash; a mismatch is a conflict, never an overwrite. A live room is the
  one exception to "conflict": it merges, because it knows exactly what it changed since its last write.
- Anything public (share pages, `/api/public`) exposes only that note's text (no frontmatter) and the images it
  embeds; an editable share writes only that note's body (frontmatter kept), with the usual hash check, and may add no embeds except images pasted in through the link (`share_uploads`: checked by their bytes, 10 MB, rate-limited); assistants' `mcp` tokens can't manage tokens, empty the trash, share, or export. Notes with `private: true` are hidden from
  `mcp` and `extension` tokens in the Vault itself (`limited()` in `notes.ts`): any new read path must go through it or
  filter on `notes.private`.
- The repo is public: keep personal details (hosts, domains, NAS paths) out of tracked files. Deployment-specific
  config lives in the git-ignored `docker-compose.override.yml`; private notes in `HANDOFF.local.md`.
- Android: application id `nz.joshp.sink`. Release builds are signed in CI from repo secrets.
- Commits: one topic each, imperative subject, a body that says why.

## Gotchas

- Don't boot an Android emulator or run Gradle locally on the maintainer's laptop (battery); use the `android.yml`
  workflow (`workflow_dispatch` on `main` builds a test APK artifact; a `v*` tag publishes a release).
- `serveStatic({ path })` reads relative to the working directory: always pass `root` + a relative `path`.
- `secureHeaders` runs outermost and overwrites headers set later; per-path header policy has to be chosen there.
- The web page caches: pages are served `no-cache`; if a deploy looks stale, it's the browser (hard reload).
- SQLite `lower()` is ASCII only; lower-case in JS before storing anything compared case-insensitively (see links).
- CodeMirror block widgets must come from a `StateField`; clicks on replaced widgets need their own mousedown
  handling (see the table widget).
