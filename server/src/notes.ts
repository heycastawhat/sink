import type { Database } from "bun:sqlite";
import { open, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { mkdirSync, statSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { now } from "./db";
import { listed, parseTodos } from "./todos";
import { EXTRACTABLE, extractText, pdfThumbnail, type Extractor } from "./extract";

/**
 * The notes vault: plain markdown files in a folder (often a NAS share), laid out the way Obsidian expects.
 * Files are the truth; the `notes` table is an index a scan can always rebuild.
 */

export const TRASH = ".trash";
export const ATTACHMENTS = "attachments";
export const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules"]);
/**
 * Version history (boards excluded): a new version at most every VERSION_GAP_MS per note, or whenever a write comes
 * after SITTING_GAP_MS without one; MAX_VERSIONS kept per note.
 */
const VERSION_GAP_MS = 10 * 60_000;
const SITTING_GAP_MS = 2 * 60_000;
const MAX_VERSIONS = 50;
/** How long a note's old paths lead to it (movedTo). */
const MOVES_KEPT_MS = 90 * 24 * 60 * 60_000;

export type NoteMeta = {
  path: string;
  title: string;
  tags: string[];
  mtime: number;
  size: number;
  hash: string;
  pinned: boolean;
  color: string | null;
  // On the account's public page (`publish: true`, Obsidian Publish's property), and open to search engines there
  // (`searchable: true`; off unless asked for).
  publish: boolean;
  searchable: boolean;
  /** `private: true`: hidden from assistants' and the extension's tokens (see `limited`). */
  private: boolean;
};
export type Note = NoteMeta & { content: string };
/** What a sync client compares a file by. */
export type FileMeta = { path: string; mtime: number; size: number; hash: string };
/** A PDF filed in a folder, shown as a card beside the notes there; `excerpt` is the start of its text. */
export type DocMeta = { path: string; title: string; mtime: number; size: number; excerpt: string };

/**
 * PDFs kept in a folder are documents the grid shows. Those in attachments/ aren't: they belong to the notes that
 * embed them.
 */
export const isDocument = (path: string) => /\.pdf$/i.test(path) && !path.toLowerCase().startsWith(ATTACHMENTS + "/");
/** A note in `.trash/`: `path` is inside the trash, `original` is where a restore puts it back. */
export type TrashedNote = {
  path: string;
  original: string;
  title: string;
  excerpt: string;
  deleted_at: number;
  size: number;
  /** Set when the note went to the trash inside a folder: that folder's path in the trash (restore it whole). */
  folder?: string;
};

/**
 * Set while a request made with an assistant's (`mcp`) or the extension's token runs. Its writes may not put a note on
 * the public page or open one to search engines, by whatever route they come: a save, a todo edit, a plugin's tool
 * appending to the daily note. Checked here, against the file as it is, because each of those can change frontmatter.
 * Private notes are hidden from it here too, so every route and tool built on the Vault leaves them out.
 */
export const assistantWrites = new AsyncLocalStorage<true>();
const limited = () => assistantWrites.getStore() === true;

/** 404 / 409 / 400 / 503 for the routes, so file system detail never reaches clients. */
export class VaultError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 413 | 503,
    message: string,
    public current?: Note | FileMeta,
  ) {
    super(message);
  }
}

/** Maps errno codes from fs (and CIFS's `soft` mount timeouts) onto statuses. */
function fsError(err: unknown, what: string): never {
  if (err instanceof VaultError) throw err;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw new VaultError(404, `${what} not found`);
  if (code === "ENAMETOOLONG") throw new VaultError(400, "that name is too long");
  if (code === "EEXIST" || code === "ENOTEMPTY") throw new VaultError(409, `${what} already exists`);
  console.warn(`[notes] ${what}: ${(err as Error).message}`);
  throw new VaultError(503, "notes storage unavailable");
}

/**
 * Checks a vault-relative path from a client: forward slashes, no `..`, no hidden segments (those belong to
 * Obsidian, git and Sink's trash), nothing Windows or SMB would choke on.
 */
export function cleanPath(raw: string, kind: "note" | "folder" | "file"): string {
  const path = raw.trim().replace(/^\/+|\/+$/g, "");
  const parts = path.split("/");
  const ok =
    path.length > 0 &&
    path.length <= 1024 &&
    parts.every((p) => p.length > 0 && p.length <= 255 && !p.startsWith(".") && !/[\\:*?"<>|\u0000-\u001f]/.test(p) && p.trim() === p);
  if (!ok) throw new VaultError(400, "invalid path");
  if (kind === "note" && !path.toLowerCase().endsWith(".md")) throw new VaultError(400, "notes must end in .md");
  return path;
}

/** A title made safe to use as a file name (Obsidian refuses the same characters). */
export function fileNameFor(title: string): string {
  const name = title
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  // Whole characters (never half an emoji), and few enough bytes that `Name 12.md` still fits a 255-byte file name.
  // What marks an app's conflict copy, or a board, survives the cut.
  const end = /(?: \(conflict[^()]{0,40}\))?(?:\.excalidraw)?$/.exec(name)![0];
  let short = "";
  for (const ch of name.slice(0, name.length - end.length)) {
    if ((short + ch + end).length > 100 || Buffer.byteLength(short + ch + end) > 200) break;
    short += ch;
  }
  return (short.trimEnd() + end).trim() || "Untitled";
}

/** What a `[[link]]` can't have in its target: `#` starts a heading, `]` ends it. */
const UNLINKABLE = /[#^[\]]/;

/** `stem` (a path) with `end` on it, its last name cut short where the two would pass a file name's 255 bytes. */
function withEnd(stem: string, end: string): string {
  const at = stem.lastIndexOf("/") + 1;
  let name = "";
  for (const ch of stem.slice(at)) {
    if (Buffer.byteLength(name + ch + end) > 255) break;
    name += ch;
  }
  return stem.slice(0, at) + name + end;
}

/** Turns free text into a safe FTS5 query: every word becomes a quoted prefix term. */
export function toFtsQuery(q: string): string | null {
  // Accents typed or pasted as marks of their own (macOS file names) would cut a word in two.
  const words = q.normalize().match(/[\p{L}\p{N}]+/gu);
  if (!words?.length) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

/** What a search narrows to besides its words: `in:Folder` (and below), `#tag` (and nested ones), `is:todo`. */
export type SearchFilters = { folders: string[]; tags: string[]; todo: boolean };

/**
 * Splits `in:Folder`, `in:"Two Words"`, `#tag` and `is:todo` out of a search; the rest is what to look for. Only
 * whole words count, so `#tag,` or `in:` alone stay ordinary text. `filters` is null when the search has none.
 */
export function parseSearch(q: string): { text: string; filters: SearchFilters | null } {
  const filters: SearchFilters = { folders: [], tags: [], todo: false };
  const text = q.replace(/(^|\s)(?:in:(?:"([^"]*)"|(\S+))|(is:todo)|#([\p{L}\p{N}_/-]+))(?=\s|$)/giu, (all, space: string, quoted, folder, todo, tag) => {
    if (todo) filters.todo = true;
    else if (tag) filters.tags.push(tag.toLowerCase().normalize());
    else {
      const name = (quoted ?? folder).trim().replace(/^\/+|\/+$/g, "").toLowerCase().normalize();
      // `in:""` names no folder: left out rather than matching nothing.
      if (name) filters.folders.push(name);
    }
    return space;
  });
  const any = filters.folders.length > 0 || filters.tags.length > 0 || filters.todo;
  return { text: text.trim(), filters: any ? filters : null };
}

/** Length as SQLite's substr() counts it: characters, where JS counts an emoji as two. */
const chars = (s: string) => [...s].length;

export const sha256 = (data: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** Splits `---` frontmatter off the top. Returns the raw YAML lines and the body after it. */
export function splitFrontmatter(content: string): { yaml: string | null; body: string } {
  // A byte order mark (Windows editors add one) sits before the first `---` and isn't part of the note.
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return m ? { yaml: m[1]!, body: content.slice(m[0].length) } : { yaml: null, body: content };
}

/**
 * Just enough YAML for the keys Sink reads: `title: x`, `tags: [a, b]` (over several lines too), `tags: a, b`, and
 * block lists.
 * Anything fancier is left alone (it's still in the file; Sink only indexes it).
 */
export function readFrontmatter(yaml: string): {
  title?: string;
  tags: string[];
  aliases: string[];
  pinned?: boolean;
  color?: string;
  publish?: boolean;
  searchable?: boolean;
  private?: boolean;
} {
  const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  // Without a comment after it: `private: true # not for assistants` is private.
  const word = (s: string) => unquote(s.replace(/\s#.*$/, "")).toLowerCase();
  const out: ReturnType<typeof readFrontmatter> = { tags: [], aliases: [] };
  const lines = yaml.split(/\r?\n/);
  // `#` with no space after it isn't a comment here: people write `tags: #a #b`.
  const uncomment = (s: string) => s.replace(/(^|\s)#(\s.*)?$/, "").trim();
  let i = 0;
  /** The list at line `i`, whose key has `value` after it; moves `i` to its last line. */
  const list = (value: string, separator: RegExp): string[] => {
    let text = uncomment(value);
    const items: string[] = [];
    for (let j = i + 1; !text && j < lines.length; j++) {
      const line = lines[j]!;
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const item = /^\s*-(?:\s+(.*))?$/.exec(line);
      if (item) items.push(unquote(uncomment(item[1] ?? "")));
      else if (!items.length && /^\s+\[/.test(line)) text = uncomment(line);
      else break;
      i = j;
    }
    if (!text) return items;
    if (text.startsWith("[") && !text.endsWith("]")) {
      let whole = text;
      for (let j = i + 1; j < lines.length && !/^\w[\w-]*:/.test(lines[j]!); j++) {
        whole += ` ${uncomment(lines[j]!)}`;
        if (!whole.endsWith("]")) continue;
        text = whole;
        i = j;
        break;
      }
    }
    return text.replace(/^\[|\]$/g, "").split(separator).map(unquote);
  };
  for (; i < lines.length; i++) {
    const m = /^(\w[\w-]*):\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "title" && value) out.title = unquote(value);
    if (key === "pinned") out.pinned = /^(true|yes|1)$/.test(word(value!));
    if (key === "publish") out.publish = /^(true|yes|1)$/.test(word(value!));
    if (key === "searchable") out.searchable = /^(true|yes|1)$/.test(word(value!));
    if (key === "private") out.private = /^(true|yes|1)$/.test(word(value!));
    if (key === "color" && COLORS.includes(word(value!))) out.color = word(value!);
    if (key === "tags" || key === "tag") out.tags.push(...list(value!, /[,\s]+/));
    // Unlike tags, aliases may hold spaces: only commas separate them.
    if (key === "aliases" || key === "alias") out.aliases.push(...list(value!, /,/));
  }
  out.tags = out.tags.map((t) => t.replace(/^#/, "").normalize()).filter(Boolean);
  out.aliases = out.aliases.filter(Boolean);
  return out;
}

/** Fenced blocks and inline code. (A line like "```npm install```" is inline code, not an opening fence.) */
const CODE = /^[ \t]*(?<fence>`{3,}(?![^\n]*`)|~{3,})[\s\S]*?(?:\n[ \t]*\k<fence>[^\n]*|(?![\s\S]))|`[^`\n]*`/gm;
/** A wikilink's alias may hold code (``[[run|`run()`]]``): it's still a link. */
const LINK_OR_CODE = new RegExp(`\\[\\[[^\\[\\]\\n]*\\]\\]|${CODE.source}`, "gm");
const CODE_OR_COMMENT = new RegExp(`(?<code>${CODE.source})|%%[\\s\\S]*?(?:%%|(?![\\s\\S]))`, "gm");

/** `#tags` in the text, Obsidian rules: not in code, not all digits, may nest with `/`. */
export function inlineTags(body: string): string[] {
  // Without quote marks, so a fence in a quote or callout starts its line too.
  // Composed, or an accent stored as a mark of its own would end the tag.
  const text = body.normalize().replace(/^[ \t]*(?:>[ \t]?)+/gm, "").replace(CODE, " ");
  const tags = [...text.matchAll(/(?:^|[\s(])#([\p{L}\p{N}_\-/]+)/gu)].map((m) => m[1]!.replace(/\/+$/, ""));
  return tags.filter((t) => t && !/^[\d/]+$/.test(t));
}

/** Keep's card colours; anything else in `color:` is ignored. */
export const COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "brown", "gray"];

/** Sets (or with null, removes) one `key: value` line in the frontmatter, creating the block if needed. */
export function setFrontmatterKey(content: string, key: string, value: string | null): string {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  content = content.slice(bom.length);
  const m = /^---\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(\r?\n|$)/.exec(content);
  const line = value === null ? null : `${key}: ${value}`;
  if (!m) return bom + (line ? `---\n${line}\n---\n${content}` : content);
  const lines = m[1] ? m[1].split(/\r?\n/) : [];
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at >= 0) line ? (lines[at] = line) : lines.splice(at, 1);
  else if (line) lines.push(line);
  const rest = content.slice(m[0].length);
  // Nothing left but our own key: drop the block rather than leave an empty one.
  if (!lines.some((l) => l.trim())) return bom + rest;
  return `${bom}---\n${lines.join("\n")}\n---\n${rest}`;
}

export const isBoard = (path: string) => path.toLowerCase().endsWith(".excalidraw.md");

/** Title, tags and searchable body of a note's text. */
export function parseNote(
  path: string,
  content: string,
): { title: string; tags: string[]; body: string; pinned: boolean; color: string | null; publish: boolean; searchable: boolean; private: boolean } {
  const { yaml, body: full } = splitFrontmatter(content);
  // `%% … %%` is an Obsidian comment; Excalidraw boards keep their whole drawing JSON in one.
  // The Excalidraw plugin's "==⚠ Switch to EXCALIDRAW VIEW … ==" banner isn't content either.
  // In a note, `%%` in code is just code (Mermaid and MATLAB comments).
  const body = (isBoard(path) ? full.replace(/%%[\s\S]*?(?:%%|$)/g, " ") : full.replace(CODE_OR_COMMENT, (all, code?: string) => (code === undefined ? " " : all)))
    .replace(/^==⚠[^\n]*$/gm, "");
  const fm = yaml ? readFrontmatter(yaml) : { tags: [], aliases: [] };
  // Not a `# comment` in a code block; and only a closing `#` run after a space is dropped ("# C#" is "C#").
  const prose = body.replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:\n[ \t]*\1[^\n]*|(?![\s\S]))/gm, "");
  const heading = isBoard(path) ? undefined : /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/m.exec(prose)?.[1]?.trim();
  const title = heading || fm.title || basename(path).replace(/(\.excalidraw)?\.md$/i, "");
  const seen = new Map<string, string>();
  for (const t of [...fm.tags, ...inlineTags(body)]) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  return { title, tags: [...seen.values()], body, pinned: fm.pinned ?? false, color: fm.color ?? null, publish: fm.publish ?? false, searchable: fm.searchable ?? false, private: fm.private ?? false };
}

type Row = { path: string; title: string; tags: string; mtime: number; size: number; hash: string; pinned: number; color: string | null; publish: number; searchable: number; private: number };

/** Card preview: the body without the heading that became the title, trimmed to whole lines. */
/**
 * Every link to another note in a file, frontmatter included: `[[target]]` (with `#heading`, `|alias`, or `!` embed;
 * in a table the alias is `\|alias`) and `[text](target.md)`. Targets come back as the backlinks lookup wants them:
 * lower case and NFC, no `.md` or `#heading`, no leading `./`, `../` or `/`. One entry per target per line, with the
 * line trimmed for display.
 */
export function parseLinks(content: string): { target: string; line: string }[] {
  const out: { target: string; line: string }[] = [];
  const norm = (ref: string) =>
    ref.trim().replace(/\\$/, "").replace(/#.*$/, "").replace(/^(\.{1,2}\/|\/)+/, "").replace(/\.md$/i, "").toLowerCase().normalize();
  // The lengths are capped (a path has at most 1024) so that a line of unclosed brackets can't take minutes.
  for (const raw of content.split("\n")) {
    if (!raw.includes("[[") && !raw.includes("](")) continue;
    const targets = new Set<string>();
    for (const m of raw.matchAll(/!?\[\[(?!\[)([^\]|]{1,1100})(?:\|[^\]]{0,1100})?\]\]/g)) targets.add(norm(m[1]!));
    // `<…>` is how a markdown link holds a path with spaces.
    for (const m of raw.matchAll(/\]\((?:<([^>\n]{1,1100}?\.md)(?:#[^>\n]{0,1100})?>|([^)>\s]{1,1100}\.md)(?:#[^)>]{0,1100})?)\)/gi)) {
      let href = (m[1] ?? m[2])!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      try {
        href = decodeURIComponent(href);
      } catch {}
      targets.add(norm(href));
    }
    // Images embedded by path (`![](attachments/scan.png)`), so a private note's are known to be its own.
    for (const m of raw.matchAll(/!\[[^[\]\n]*\]\((?:<([^<>\n]+)>|(?!<)((?:[^()\s]|\([^()\s]{0,1100}\)){1,1100}))/g)) {
      let href = (m[1] ?? m[2])!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
      try {
        href = decodeURIComponent(href);
      } catch {}
      targets.add(norm(href));
    }
    targets.delete("");
    const line = raw.trim().slice(0, 240);
    for (const target of targets) out.push({ target, line });
  }
  return out;
}

export type Mention = { start: number; end: number; text: string; before: string; after: string };

/**
 * Plain-text occurrences of any of `terms` as whole words (any case; `\p{L}` knows more than SQLite's ASCII
 * `lower()`), skipping what isn't prose or is already a link: frontmatter, code, `[[wikilinks]]`, `[text](links)`,
 * bare URLs and `%%comments%%`. `before`/`after` are the rest of the line around it, for a snippet.
 */
export function findMentions(content: string, terms: string[]): Mention[] {
  const skip: [number, number][] = [];
  const fm = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (fm) skip.push([0, fm[0].length]);
  for (const re of [
    /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:\n[ \t]*\1[^\n]*|(?![\s\S]))/gm,
    /`[^`\n]*`/g,
    /!?\[\[[^\]]*\]\]/g,
    /!?\[[^\]\n]*\]\([^)\n]*\)/g,
    /https?:\/\/[^\s)>\]]+/g,
    /%%[\s\S]*?(?:%%|(?![\s\S]))/g,
  ])
    for (const m of content.matchAll(re)) skip.push([m.index, m.index + m[0].length]);
  const found: Mention[] = [];
  // Longest first, so "Soil mix" claims its words before an alias "Soil" can.
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const words = term.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${words.join("[ \\t]+")}(?![\\p{L}\\p{N}_])`, "giu");
    for (const m of content.matchAll(re)) {
      const start = m.index, end = start + m[0].length;
      if (skip.some(([a, b]) => start < b && end > a) || found.some((f) => start < f.end && end > f.start)) continue;
      const lineStart = content.lastIndexOf("\n", start - 1) + 1;
      const lineEnd = content.indexOf("\n", end) < 0 ? content.length : content.indexOf("\n", end);
      const from = Math.max(lineStart, start - 60), to = Math.min(lineEnd, end + 80);
      const before = content.slice(from, start).replace(from === lineStart ? /^\s*(?:[-*+]\s+(?:\[.\]\s+)?|\d+[.)]\s+|#{1,6}\s+|>\s*)*/ : /^/, "");
      found.push({ start, end, text: m[0], before: (from > lineStart ? "…" : "") + before, after: content.slice(end, to).trimEnd() + (to < lineEnd ? "…" : "") });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

type Renamed = { oldFull: string; oldName: string; newFull: string; newName: string; wikiFull?: string; byName: boolean; others?: string[] };

/**
 * Rewrites links to a note that moved (see Vault.relink), but not in code. `oldFull`/`oldName` are lower case and
 * NFC, without ".md".
 */
export function rewriteLinks(content: string, m: Renamed): string {
  let out = "";
  let at = 0;
  for (const code of content.matchAll(LINK_OR_CODE)) {
    if (code[0].startsWith("[[")) continue;
    out += rewriteProse(content.slice(at, code.index), m) + code[0];
    at = code.index + code[0].length;
  }
  return out + rewriteProse(content.slice(at), m);
}

function rewriteProse(content: string, m: Renamed): string {
  // A partial path (`[[Notes/todo]]` for `Work/Notes/todo`) is ours only if no other note answers to it too.
  const ours = (n: string) => n === m.oldFull || (m.oldFull.endsWith("/" + n) && !m.others?.some((o) => o === n || o.endsWith("/" + n)));
  const norm = (t: string) => t.trim().replace(/^(\.{1,2}\/|\/)+/, "").replace(/\.md$/i, "").toLowerCase().normalize();
  // A table cell escapes the alias's pipe (`[[target\|alias]]`): the backslash belongs with the alias, not the target.
  const wiki = content.replace(/(!?\[\[)(?!\[)([^\]|#\\]{1,1100})((?:#[^\]|\\]{0,1100})?(?:\\?\|[^\]]{0,1100})?\]\])/g, (all, open: string, t: string, rest: string) => {
    const n = norm(t);
    const ext = /\.md\s*$/i.test(t) ? ".md" : "";
    if (t.includes("/")) return ours(n) ? `${open}${m.wikiFull ?? m.newFull}${ext}${rest}` : all;
    return m.byName && n === m.oldName ? `${open}${m.newName}${ext}${rest}` : all;
  });
  return wiki.replace(/\]\((?:<([^>\n]{1,1100}?\.md)(#[^>\n]{0,1100})?>|([^)>\s]{1,1100}\.md)(#[^)>]{0,1100})?)\)/gi, (all, angled?: string, angledAnchor?: string, bare?: string, bareAnchor?: string) => {
    const href = (angled ?? bare)!;
    const anchor = (angled ? angledAnchor : bareAnchor) ?? "";
    const close = angled ? ">" : "";
    let decoded = href;
    try {
      decoded = decodeURIComponent(href);
    } catch {}
    if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return all;
    const n = norm(decoded);
    // A path relative to its note stays if it still fits (both moved with their folder).
    const partial = n.includes("/") && ours(n) && !m.newFull.toLowerCase().normalize().endsWith(`/${n}`);
    const to = n === m.oldFull || partial ? m.newFull : m.byName && n === m.oldName ? m.newName : null;
    if (to === null) return all;
    // encodeURI leaves these, and each would end the link or its path early.
    const next = close ? `${to}.md` : encodeURI(`${to}.md`).replace(/[()#?]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    return `](${close ? "<" : ""}${next}${anchor}${close})`;
  });
}

/**
 * The first image a note embeds (`![[photo.jpg|300]]` or `![alt](Attachments/photo.jpg)`), as the name or vault path
 * the attachment route takes, for the card. Images on the web aren't fetched for cards.
 */
export function firstImage(body: string): string | null {
  for (const m of body.matchAll(/!\[\[([^\]|#]+)[^\]]*\]\]|!\[[^\]]*\]\(<?([^)>]+?)>?(?:\s+"[^"]*")?\)/g)) {
    let ref = (m[1] ?? m[2]!).trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || !/\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i.test(ref)) continue;
    try {
      ref = decodeURIComponent(ref);
    } catch {}
    return ref.replace(/^(\.{1,2}\/|\/)+/, "");
  }
  return null;
}

export function cardText(body: string, title: string): string {
  const lines = body.replace(/^\s+/, "").split("\n");
  if (lines[0]?.replace(/^#+\s*/, "").trim() === title) lines.shift();
  const text = lines.join("\n").trim();
  // Cut at a line end when there is one, so a card doesn't end on half a word ("- Bui").
  return text.length <= 400 ? text : text.slice(0, 400).replace(/\n[^\n]*$/, "").trimEnd();
}

export class Vault {
  readonly dir: string;
  private scanning: Promise<ScanResult> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Folder paths seen by the last scan (and created since), so empty folders still show. */
  private folders = new Set<string>();
  /** Non-note files by lowercase name, for resolving `![[image.png]]` embeds. */
  private files = new Map<string, string[]>();
  /** Hash of each attachment as of its size and mtime, so listing them doesn't read them all every time. */
  private hashes = new Map<string, FileMeta>();
  /** Size and mtime of each document since the last scan, so listing them doesn't stat them all every time. */
  private docStats = new Map<string, { mtime: number; size: number }>();
  private scanned = false;
  /** Emits "event" with a VaultEvent. */
  readonly events = new EventEmitter();
  /** Reads attachments' text for search (tests swap in a stub). */
  extractor: Extractor = extractText;
  /** Renders a document's card picture (tests swap in a stub). */
  thumbnailer: (abs: string) => Promise<Uint8Array | null> = pdfThumbnail;
  private thumbs = new Map<string, Promise<Uint8Array | null>>();
  private extracting: Promise<void> | null = null;
  private extractAgain = false;

  /** The stream filters events for limited tokens even when the change came from a full account. */
  emit(event: VaultEvent) {
    const secret = event.private ?? (event.type === "file.changed" ? this.isPrivateFile(event.path) : this.isPrivate(event.path));
    this.events.emit("event", { ...event, private: secret });
  }

  private isPrivate(path: string) {
    return this.db.query<{ private: number }, [string]>("SELECT private FROM notes WHERE path = ?").get(path)?.private === 1;
  }

  /** A private note (or its file), and the caller may not see it: answered as if it weren't there. */
  private hide(path: string) {
    if (limited() && this.isPrivate(path)) throw new VaultError(404, "note not found");
    if (this.files.get(fileKey(path))?.includes(path) && this.fileHidden(path)) throw new VaultError(404, "file not found");
  }

  /** As `hide`, and when the note is gone too: its history outlives its row, which is what said it was private. */
  private hideVersions(path: string) {
    if (limited() && this.row(path)?.private !== 0) throw new VaultError(404, "note not found");
  }

  /** SQL that leaves out private notes (table alias `n`) for a caller that may not see them. */
  private get shown() {
    return limited() ? "n.private = 0" : "1";
  }

  /**
   * An attachment only private notes embed (`![[name]]` or by path), hidden like them. One that a note the caller can
   * see embeds too stays visible. private_files has what private notes that are gone embedded.
   */
  private isPrivateFile(path: string) {
    // The full path and every shorter end of it: an embed's path may be relative to its note.
    const refs = path.toLowerCase().normalize().split("/").map((_, i, parts) => parts.slice(i).join("/"));
    const list = refs.map((_, i) => `?${i + 1}`).join(", ");
    const embeds = this.db
      .query<{ private: number }, string[]>(
        `SELECT n.private FROM links l JOIN notes n ON n.path = l.src WHERE l.target IN (${list})
         UNION SELECT 1 FROM private_files WHERE target IN (${list})`,
      )
      .all(...refs)
      .map((r) => r.private);
    return embeds.includes(1) && !embeds.includes(0);
  }

  private fileHidden(path: string) {
    return limited() && this.isPrivateFile(path);
  }

  constructor(
    readonly db: Database,
    dir: string,
    private timeZone = "UTC",
  ) {
    this.dir = resolve(dir);
    mkdirSync(this.dir, { recursive: true });
    // Reminders are indexed as instants and a scan skips unchanged notes, so a changed time zone has to be applied here.
    const update = db.query("UPDATE todos SET remind_at = ? WHERE path = ? AND line = ?");
    db.transaction(() => {
      for (const t of db.query<{ path: string; line: number; raw: string; remind_at: number }, []>("SELECT path, line, raw, remind_at FROM todos WHERE remind_at IS NOT NULL").all()) {
        const at = parseTodos(t.raw.trimStart(), timeZone)[0]?.remind_at ?? null;
        if (at !== t.remind_at) update.run(at, t.path, t.line);
      }
    })();
  }

  private realDir: Promise<string> | null = null;

  /**
   * Absolute path for a vault-relative one, after following symlinks: a link synced into the vault (Syncthing and
   * git carry them) must not reach the server's own files. Where the path doesn't exist yet, its nearest existing
   * parent is checked instead.
   */
  async abs(path: string): Promise<string> {
    const abs = resolve(this.dir, path);
    if (!abs.startsWith(this.dir + sep)) throw new VaultError(400, "invalid path");
    const root = await (this.realDir ??= realpath(this.dir).catch((err) => {
      this.realDir = null;
      throw err;
    }));
    for (let p = abs; ; p = dirname(p)) {
      try {
        const real = await realpath(p);
        if (real !== root && !real.startsWith(root + sep)) throw new VaultError(400, "invalid path");
        return abs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT" || dirname(p) === p) throw err;
      }
    }
  }

  // ---- index

  // One transaction: on its own, each link and todo would be a commit that waits for the disk with everyone else waiting.
  private index(path: string, content: string, size: number, mtime: number, hash = sha256(content)): NoteMeta {
    return this.db.transaction(() => this.indexRows(path, content, size, mtime, hash))();
  }

  private indexRows(path: string, content: string, size: number, mtime: number, hash: string): NoteMeta {
    const { title, tags, body, pinned, color, publish, searchable, private: secret } = parseNote(path, content);
    this.db
      .query(
        `INSERT INTO notes (path, title, tags, body, hash, size, mtime, indexed_at, pinned, color, publish, searchable, private) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET title = excluded.title, tags = excluded.tags, body = excluded.body,
           hash = excluded.hash, size = excluded.size, mtime = excluded.mtime, indexed_at = excluded.indexed_at,
           pinned = excluded.pinned, color = excluded.color, publish = excluded.publish, searchable = excluded.searchable,
           private = excluded.private`,
      )
      .run(path, title, JSON.stringify(tags), body, hash, size, mtime, now(), pinned ? 1 : 0, color, publish ? 1 : 0, searchable ? 1 : 0, secret ? 1 : 0);
    this.db.query("DELETE FROM moves WHERE old = ?").run(path);
    this.db.query("DELETE FROM todos WHERE path = ?").run(path);
    if (!isBoard(path)) {
      const insert = this.db.query(
        "INSERT INTO todos (path, line, raw, text, status, due, remind_at, done_on, priority, start, scheduled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const t of parseTodos(content, this.timeZone))
        if (listed(path, t)) insert.run(path, t.line, t.raw, t.text, t.status, t.due, t.remind_at, t.done_on, t.priority, t.start, t.scheduled);
    }
    this.db.query("DELETE FROM links WHERE src = ?").run(path);
    const link = this.db.query("INSERT INTO links (src, target, line) VALUES (?, ?, ?)");
    for (const l of parseLinks(content)) link.run(path, l.target, l.line);
    for (let d = dirname(path); d !== "."; d = dirname(d)) this.folders.add(d);
    return { path, title, tags, mtime, size, hash, pinned, color, publish, searchable, private: secret };
  }

  private unindex(path: string) {
    this.db.query("DELETE FROM notes WHERE path = ?").run(path);
  }

  /**
   * Walks the vault and brings the index in line: new and changed files (by mtime + size) are read and
   * re-indexed, vanished ones dropped. CIFS has no inotify, so this runs on a timer and after errors.
   */
  scan(): Promise<ScanResult> {
    this.scanning ??= this.walkAndIndex().finally(() => (this.scanning = null));
    return this.scanning;
  }

  private async walkAndIndex(): Promise<ScanResult> {
    const known = new Map(
      this.db
        .query<{ path: string; size: number; mtime: number; private: number }, []>("SELECT path, size, mtime, private FROM notes")
        .all()
        .map((r) => [r.path, r]),
    );
    const building = known.size === 0;
    const started = now();
    const folders = new Set<string>();
    const files = new Map<string, string[]>();
    const seen = new Set<string>();
    const result: ScanResult = { added: 0, updated: 0, removed: 0, notes: 0 };
    const foldersBefore = new Set(this.folders);
    const filesBefore = new Set([...this.files.values()].flat());

    // A file or folder Sink isn't let read stays in the index as it was. One of those mustn't stop the scan (a share
    // that's gone fails at the top folder instead), or look deleted.
    const denied = (path: string) => (err: NodeJS.ErrnoException) => {
      if (!isDenied(err)) return vanished(err);
      console.warn(`[notes] can't read ${path}: ${err.message}`);
      const at = (p: string) => p === path || p.startsWith(path + "/");
      for (const p of known.keys()) if (at(p)) seen.add(p);
      for (const f of foldersBefore) if (at(f)) folders.add(f);
      for (const f of filesBefore) if (at(f)) files.set(fileKey(f), [...(files.get(fileKey(f)) ?? []), f]);
      return null;
    };
    const walk = async (rel: string) => {
      const entries = await readdir(rel ? join(this.dir, rel) : this.dir, { withFileTypes: true }).catch(rel ? denied(rel) : undefined);
      if (entries === null) return;
      if (!entries) return void folders.delete(rel);
      for (const e of entries) {
        if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          folders.add(path);
          await walk(path);
          continue;
        }
        if (!e.isFile()) continue;
        if (!e.name.toLowerCase().endsWith(".md")) {
          const key = fileKey(path);
          files.set(key, [...(files.get(key) ?? []), path]);
          continue;
        }
        const abs = join(this.dir, path);
        const st = await stat(abs).catch(denied(path));
        if (!st) continue;
        const prev = known.get(path);
        // Under the note's lock, or one trashed, moved or saved between the read and the indexing comes back as it was.
        const there =
          (prev && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs)) ||
          (await this.locked(path, async () => {
            const st = await stat(abs).catch(denied(path));
            if (!st) return false;
            if (st.size > MAX_NOTE_BYTES) return true;
            const content = await readFile(abs, "utf8").catch(denied(path));
            if (typeof content !== "string") return false;
            const before = this.row(path)?.hash;
            const m = this.index(path, content, st.size, Math.floor(st.mtimeMs));
            prev ? result.updated++ : result.added++;
            // A touched file with the same text isn't a change worth telling anyone about.
            // Nor is filling an empty index (a new or rebuilt database): those notes aren't new, just new to us.
            if (before !== m.hash && !building) this.emit({ type: before ? "note.updated" : "note.created", path, source: "external" });
            return true;
          }));
        if (!there) continue;
        seen.add(path);
        result.notes++;
      }
    };

    try {
      await walk("");
    } catch (err) {
      // Half a walk would look like mass deletion; keep the old index until the share is back.
      console.warn(`[notes] scan failed: ${(err as Error).message}`);
      throw new VaultError(503, "notes storage unavailable");
    }
    this.db.transaction(() => {
      for (const path of known.keys()) {
        if (seen.has(path)) continue;
        // One moved or trashed during the walk has no row now, and one restored or saved has a new one.
        const row = this.db.query<{ indexed_at: number }, [string]>("SELECT indexed_at FROM notes WHERE path = ?").get(path);
        if (!row || row.indexed_at > started) continue;
        this.unindex(path);
        // The next note to be put here isn't the one that was shared.
        this.db.query("DELETE FROM shares WHERE path = ?").run(path);
        result.removed++;
        this.emit({ type: "note.deleted", path, source: "external", private: known.get(path)!.private === 1 });
      }
    })();
    // Taken out of the trash by hand: its row would purge whatever lands there next. (No .trash at all is more likely an
    // unmounted share.)
    if (await exists(join(this.dir, TRASH)))
      for (const { path } of this.trashRows())
        if (!(await exists(join(this.dir, TRASH, path)).catch(() => true))) this.db.query("DELETE FROM trash WHERE path = ?").run(path);
    // What was added, moved or trashed here during the walk, which may have been past already.
    for (const f of this.folders) if (!foldersBefore.has(f)) folders.add(f);
    for (const f of foldersBefore) if (!this.folders.has(f)) folders.delete(f);
    this.folders = folders;
    this.keepChanges(files, filesBefore);
    const before = new Set([...this.files.values()].flat().filter(isDocument));
    const after = new Set([...files.values()].flat().filter(isDocument));
    if (this.scanned) {
      for (const path of after) if (!before.has(path)) this.emit({ type: "file.changed", path, source: "external" });
      for (const path of before) if (!after.has(path)) this.emit({ type: "file.changed", path, source: "external" });
    }
    this.scanned = true;
    this.files = files;
    this.docStats.clear();
    void this.indexAttachments().catch(() => {});
    return result;
  }

  /** Brings `files`, from a walk that began when `this.files` held `before`, up to date with what changed here since. */
  private keepChanges(files: Map<string, string[]>, before: Set<string>) {
    const current = new Set([...this.files.values()].flat());
    for (const path of current) {
      const key = fileKey(path);
      if (!before.has(path) && !files.get(key)?.includes(path)) files.set(key, [...(files.get(key) ?? []), path]);
    }
    for (const path of before) {
      const key = fileKey(path);
      if (!current.has(path) && files.has(key)) files.set(key, files.get(key)!.filter((p) => p !== path));
    }
  }

  /**
   * Brings attachment_text in line with the files the last scan found. One file at a time and never awaited by a
   * scan or a save: OCR takes seconds a photo. Called again while running, it goes round once more when done.
   */
  indexAttachments(): Promise<void> {
    if (this.extracting) {
      this.extractAgain = true;
      return this.extracting;
    }
    this.extracting = (async () => {
      do {
        this.extractAgain = false;
        await this.extractPass();
      } while (this.extractAgain);
    })().finally(() => (this.extracting = null));
    return this.extracting;
  }

  private async extractPass() {
    const known = new Map(
      this.db
        .query<{ path: string; size: number; mtime: number }, []>("SELECT path, size, mtime FROM attachment_text")
        .all()
        .map((r) => [r.path, r]),
    );
    const paths = [...this.files.values()].flat().filter((p) => EXTRACTABLE.test(p));
    const live = new Set(paths);
    for (const path of known.keys()) if (!live.has(path)) this.db.query("DELETE FROM attachment_text WHERE path = ?").run(path);
    for (const path of paths) {
      try {
        const abs = await this.abs(path);
        const st = await stat(abs);
        const mtime = Math.floor(st.mtimeMs);
        const prev = known.get(path);
        if (prev && prev.size === st.size && prev.mtime === mtime) continue;
        // A file that fails is stored empty, so it isn't retried every scan until it changes.
        const text = await this.extractor(abs).catch(() => "");
        if (text === null) continue;
        this.db
          .query(
            `INSERT INTO attachment_text (path, name, lpath, size, mtime, text) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, text = excluded.text`,
          )
          .run(path, fileKey(path), path.toLowerCase().normalize(), st.size, mtime, text);
      } catch {}
    }
  }

  start(intervalMs: number) {
    const run = () => this.scan().catch(() => {});
    void run();
    this.timer = setInterval(run, intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  // ---- reading

  /**
   * Whether a note passes a search's filters: in one of the folders (or below), has every tag (or one nested under
   * it), and with `is:todo` has an open todo on the Todos list. Compared in JS: SQLite's lower() is ASCII only.
   */
  private keeper(filters: SearchFilters | undefined): (r: { path: string; tags: string }) => boolean {
    if (!filters) return () => true;
    const open = filters.todo ? new Set(this.db.query<{ path: string }, []>("SELECT DISTINCT path FROM todos WHERE status = 'open'").all().map((t) => t.path)) : null;
    return (r) => {
      const path = r.path.toLowerCase().normalize();
      if (filters.folders.length && !filters.folders.some((f) => path.startsWith(f + "/"))) return false;
      if (open && !open.has(r.path)) return false;
      if (!filters.tags.length) return true;
      const tags = (JSON.parse(r.tags) as string[]).map((t) => t.toLowerCase());
      return filters.tags.every((want) => tags.some((t) => t === want || t.startsWith(want + "/")));
    };
  }

  /** Documents (PDFs) in the folders a search names; none when it asks for tags or todos, which a PDF has none of. */
  documentMatches(path: string, filters: SearchFilters): boolean {
    if (filters.tags.length || filters.todo) return false;
    return !filters.folders.length || filters.folders.some((f) => path.toLowerCase().normalize().startsWith(f + "/"));
  }

  /** Every note, pinned first then newest, each with the start of its text and its first image for a card preview. */
  list(filters?: SearchFilters): { notes: (NoteMeta & { excerpt: string; image: string | null })[]; folders: string[] } {
    const keep = this.keeper(filters);
    const notes = this.db
      .query<Row & { excerpt: string; head: string }, []>(
        `SELECT path, title, tags, mtime, size, hash, pinned, color, publish, searchable, private, substr(body, 1, 600) AS excerpt, substr(body, 1, 4000) AS head
         FROM notes n WHERE ${this.shown} ORDER BY pinned DESC, mtime DESC`,
      )
      .all()
      .filter(keep)
      .map(({ head, ...r }) => ({ ...meta(r), excerpt: cardText(r.excerpt, r.title), image: isBoard(r.path) ? null : firstImage(head) }));
    return { notes, folders: [...this.folders].sort((a, b) => a.localeCompare(b)) };
  }

  /** Every document (see isDocument), newest first. */
  async documents(): Promise<DocMeta[]> {
    const text = this.db.query<{ text: string }, [string]>("SELECT substr(text, 1, 800) AS text FROM attachment_text WHERE path = ?");
    const out: DocMeta[] = [];
    for (const path of [...this.files.values()].flat().filter((p) => isDocument(p) && !this.fileHidden(p))) {
      let st = this.docStats.get(path);
      if (!st) {
        try {
          const s = await stat(await this.abs(path));
          st = { mtime: Math.floor(s.mtimeMs), size: s.size };
        } catch {
          continue;
        }
        this.docStats.set(path, st);
      }
      // pdftotext keeps the page's line breaks and form feeds; a card wants flowing text.
      const excerpt = (text.get(path)?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
      out.push({ path, title: basename(path, extname(path)), ...st, excerpt });
    }
    return out.sort((a, b) => b.mtime - a.mtime);
  }

  /** Every note's path, mtime, size and hash, without the excerpts `list` adds. */
  manifest(): FileMeta[] {
    return this.db.query<FileMeta, []>(`SELECT path, mtime, size, hash FROM notes n WHERE ${this.shown}`).all();
  }

  /**
   * Every non-note file (images, PDFs, boards' drawings, anything else) with its hash. A file or folder Sink isn't let
   * read fails it all, as one left out would look deleted; given `unreadable`, it's named there instead.
   */
  async attachments(unreadable?: string[]): Promise<FileMeta[]> {
    const out: FileMeta[] = [];
    const hashes = new Map<string, FileMeta>();
    const before = new Set([...this.files.values()].flat());
    const walk = async (rel: string) => {
      for (const e of (await readdir(rel ? join(this.dir, rel) : this.dir, { withFileTypes: true }).catch(rel ? skipped(rel, unreadable) : undefined)) ?? []) {
        if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path);
        else if (e.isFile() && !e.name.toLowerCase().endsWith(".md")) {
          try {
            cleanPath(path, "file");
          } catch {
            continue;
          }
          const abs = join(this.dir, path);
          const st = await stat(abs).catch(skipped(path, unreadable));
          if (!st) continue;
          const mtime = Math.floor(st.mtimeMs);
          let m = this.hashes.get(path);
          if (!m || m.size !== st.size || m.mtime !== mtime) {
            const bytes = await readFile(abs).catch(skipped(path, unreadable));
            if (!bytes) continue;
            m = { path, mtime, size: st.size, hash: sha256(bytes) };
          }
          hashes.set(path, m);
          out.push(m);
        }
      }
    };
    try {
      await walk("");
    } catch (err) {
      fsError(err, "attachments");
    }
    this.hashes = hashes;
    // The walk is fresher than the last scan: fetching by path shouldn't fall back to a same-named file elsewhere.
    const files = new Map<string, string[]>();
    const there = [...before].filter((f) => unreadable?.some((p) => f === p || f.startsWith(p + "/")));
    for (const path of [...out.map((m) => m.path), ...there]) files.set(fileKey(path), [...(files.get(fileKey(path)) ?? []), path]);
    this.keepChanges(files, before);
    this.files = files;
    this.docStats.clear();
    return out.filter((m) => !this.fileHidden(m.path));
  }

  /**
   * Notes that link here, Obsidian's "linked mentions": `[[Name]]`, `[[Folder/Name]]` or any end of the path, the
   * note's title, with `#heading` or `|alias`, and `[text](Folder/Name.md)`, in any case. Each comes with up to three
   * of the lines that link. Read from the links table, so it's an index lookup, not a scan.
   */
  backlinks(path: string): { path: string; title: string; lines: string[] }[] {
    const clean = cleanPath(path, "note");
    this.hide(clean);
    const target = clean.replace(/\.md$/i, "").toLowerCase().normalize();
    const parts = target.split("/");
    // The full path, every shorter end of it ("garden/soil", "soil"), and the title.
    const refs = new Set(parts.map((_, i) => parts.slice(i).join("/")));
    const title = this.row(clean)?.title;
    if (title) refs.add(title.toLowerCase().normalize());
    const list = [...refs];
    const rows = this.db
      .query<{ src: string; title: string; line: string }, string[]>(
        `SELECT l.src, n.title, l.line FROM links l JOIN notes n ON n.path = l.src
         WHERE l.target IN (${list.map(() => "?").join(", ")}) AND l.src != ? AND ${this.shown}
         ORDER BY n.mtime DESC, l.rowid`,
      )
      .all(...list, clean);
    const out = new Map<string, { path: string; title: string; lines: string[] }>();
    for (const r of rows) {
      const hit = out.get(r.src) ?? (out.size < 50 ? { path: r.src, title: r.title, lines: [] } : null);
      if (!hit) continue;
      out.set(r.src, hit);
      if (hit.lines.length < 3 && !hit.lines.includes(r.line)) hit.lines.push(r.line);
    }
    return [...out.values()];
  }

  /** What to look for in other notes: this note's title and its frontmatter `aliases`. */
  private async mentionTerms(clean: string): Promise<string[]> {
    const note = await this.read(clean);
    const yaml = splitFrontmatter(note.content).yaml;
    const all = [note.title, ...(yaml ? readFrontmatter(yaml).aliases : [])];
    return all.filter((t, i) => /[\p{L}\p{N}]/u.test(t) && all.findIndex((u) => u.toLowerCase() === t.toLowerCase()) === i);
  }

  /**
   * Obsidian's "unlinked mentions": notes that write this note's title (or an alias) as plain text, outside any link
   * (a note that links here elsewhere can still have some). The FTS index narrows the notes to read (a phrase per term, so a superset: it stems); `findMentions`
   * decides. Each note comes with its hash, which `linkMention` needs.
   */
  async mentions(path: string): Promise<{ path: string; title: string; hash: string; mentions: Mention[] }[]> {
    const clean = cleanPath(path, "note");
    const terms = await this.mentionTerms(clean);
    const phrases = terms.map((t) => t.match(/[\p{L}\p{N}]+/gu)!.join(" "));
    if (!phrases.length) return [];
    const candidates = this.db
      .query<{ path: string }, string[]>(
        `SELECT n.path FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ? AND n.path != ? AND n.path NOT LIKE '%.excalidraw.md' AND ${this.shown}
         ORDER BY n.mtime DESC LIMIT 100`,
      )
      .all(`body : (${phrases.map((p) => `"${p}"`).join(" OR ")})`, clean);
    const out = [];
    for (const c of candidates) {
      if (out.length >= 50) break;
      const note = await this.read(c.path).catch(() => null);
      const found = note ? findMentions(note.content, terms) : [];
      if (note && found.length) out.push({ path: note.path, title: note.title, hash: note.hash, mentions: found.slice(0, 5) });
    }
    return out;
  }

  /**
   * Turns one unlinked mention (as `mentions` listed it) in `path` into a link to `target`. Offsets only mean
   * something in the text they came from, so anything but the exact `baseHash` is a conflict, as in `write`.
   */
  async linkMention(path: string, target: string, start: number, text: string, baseHash: string): Promise<NoteMeta> {
    const clean = cleanPath(path, "note");
    const to = cleanPath(target, "note");
    const note = await this.read(clean);
    if (note.hash !== baseHash) throw new VaultError(409, "note changed since it was read", note);
    const hit = findMentions(note.content, await this.mentionTerms(to)).find((m) => m.start === start && m.text === text);
    if (!hit) throw new VaultError(409, "mention not found", note);
    // The file name is what a link resolves to elsewhere (Obsidian); the whole path when another folder shares it.
    const name = basename(to).replace(/\.md$/i, "");
    const taken = this.db.query<{ path: string }, []>("SELECT path FROM notes").all().filter((r) => basename(r.path).toLowerCase() === `${name.toLowerCase()}.md`);
    const ref = taken.length > 1 ? to.replace(/\.md$/i, "") : name;
    const lineStart = note.content.lastIndexOf("\n", start - 1) + 1;
    // A table cell escapes the alias's pipe.
    const bar = /^\s*\|/.test(note.content.slice(lineStart, start)) ? "\\|" : "|";
    const link = `[[${ref}${text === name ? "" : bar + text}]]`;
    return this.write(clean, note.content.slice(0, start) + link + note.content.slice(hit.end), baseHash);
  }

  /**
   * A search that found nothing, with its half-typed words completed from the text they're in; null if there's nothing
   * to complete. The index holds word stems, so "organiz" isn't the start of anything there: "organization" is "organ".
   */
  private completed(fts: string): string | null {
    let any = false;
    const terms = [...fts.matchAll(/"([^"]+)"\*?/g)].map(([term, word]) => {
      // Stems only differ from the start of the word further in than this.
      if (!term.endsWith("*") || word!.length < 4) return term;
      const texts = this.db
        .query<{ text: string }, [string]>(
          `SELECT * FROM (SELECT title || ' ' || body AS text FROM notes n WHERE text LIKE ?1 AND ${this.shown} LIMIT 200)
           UNION ALL SELECT * FROM (SELECT text FROM attachment_text WHERE text LIKE ?1 LIMIT 200)`,
        )
        .all(`%${word}%`);
      const whole = new Set<string>();
      for (const { text } of texts) for (const [w] of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${word}[\\p{L}\\p{N}]*`, "giu"))) whole.add(w.toLowerCase());
      if (!whole.size) return term;
      any = true;
      return `(${[...whole].slice(0, 50).map((w) => `"${w}"`).join(" OR ")})`;
    });
    return any ? terms.join(" AND ") : null;
  }

  /**
   * Notes whose own text matches, then notes embedding (`![[file]]`) a PDF or image whose text matches. Those name
   * the attachment, and their snippet starts with its file name so every client shows where the words were.
   */
  search(fts: string, limit: number, filters?: SearchFilters) {
    const items = this.searchNotes(fts, limit, filters);
    const whole = items.length ? null : this.completed(fts);
    return whole ? this.searchNotes(whole, limit, filters) : items;
  }

  private searchNotes(fts: string, limit: number, filters?: SearchFilters) {
    // Filtering happens after the query, so with filters it isn't cut to the limit first (a vault's matches are few).
    const sqlLimit = filters ? -1 : limit;
    const keep = this.keeper(filters);
    const ranked = this.db
      .query<Row & { id: number }, [string, number]>(
        `SELECT n.rowid AS id, n.path, n.title, n.tags, n.mtime, n.size, n.hash, n.pinned, n.color, n.publish, n.searchable, n.private
         FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ? AND ${this.shown} ORDER BY bm25(notes_fts, 2.0, 5.0, 1.0, 3.0) LIMIT ?`,
      )
      .all(fts, sqlLimit)
      .filter(keep)
      .slice(0, limit);
    // Asked for with the ranking, SQLite would make a snippet for every match and then throw most of them away. The
    // unary + has it run the search once and pick these rows out, rather than run it again for each.
    const snippets = new Map(
      this.db
        .query<{ id: number; snippet: string }, [string, string]>(
          `SELECT rowid AS id, snippet(notes_fts, 2, '[', ']', '…', 16) AS snippet FROM notes_fts
           WHERE notes_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
        )
        .all(fts, JSON.stringify(ranked.map((r) => r.id)))
        .map((r) => [r.id, r.snippet]),
    );
    const items: (NoteMeta & { snippet: string; attachment?: string })[] = ranked.map(({ id, ...r }) => ({ ...meta(r), snippet: snippets.get(id)! }));
    const seen = new Set(items.map((i) => i.path));
    const hits = this.db
      .query<Row & { snippet: string; attachment: string }, [string, number]>(
        `SELECT n.path, n.title, n.tags, n.mtime, n.size, n.hash, n.pinned, n.color, n.publish, n.searchable, n.private, a.path AS attachment,
           snippet(attachment_fts, 0, '[', ']', '…', 16) AS snippet
         FROM attachment_fts JOIN attachment_text a ON a.rowid = attachment_fts.rowid
           JOIN links l ON l.target IN (
             -- Its path and every shorter end of it, down to the name: an embed's path may be relative to its note.
             WITH RECURSIVE ends(t) AS (SELECT a.lpath UNION ALL SELECT substr(t, instr(t, '/') + 1) FROM ends WHERE instr(t, '/'))
             SELECT t FROM ends
           ) JOIN notes n ON n.path = l.src
         WHERE attachment_fts MATCH ? AND ${this.shown} ORDER BY bm25(attachment_fts) LIMIT ?`,
      )
      .all(fts, sqlLimit)
      .filter(keep);
    for (const { attachment, snippet, ...r } of hits) {
      if (items.length >= limit || seen.has(r.path)) continue;
      seen.add(r.path);
      items.push({ ...meta(r), snippet: `${basename(attachment)}: ${snippet}`, attachment });
    }
    return items;
  }

  /** Documents whose text matches, with a snippet. */
  searchDocuments(fts: string, limit: number, filters?: SearchFilters) {
    const items = this.searchDocs(fts, limit, filters);
    const whole = items.length ? null : this.completed(fts);
    return whole ? this.searchDocs(whole, limit, filters) : items;
  }

  private searchDocs(fts: string, limit: number, filters?: SearchFilters) {
    // Attachments and PDFs outside the requested folder can outrank every visible document.
    const rows = this.db
      .query<{ path: string; mtime: number; snippet: string }, [string]>(
        `SELECT a.path, a.mtime, snippet(attachment_fts, 0, '[', ']', '…', 16) AS snippet
         FROM attachment_fts JOIN attachment_text a ON a.rowid = attachment_fts.rowid
         WHERE attachment_fts MATCH ? ORDER BY bm25(attachment_fts)`,
      )
      .all(fts);
    const results = [];
    for (const { path, mtime, snippet } of rows) {
      if (!isDocument(path) || (filters && !this.documentMatches(path, filters))) continue;
      if (!this.files.get(fileKey(path))?.includes(path) || this.fileHidden(path)) continue;
      results.push({ path, title: basename(path, extname(path)), mtime, snippet: snippet.replace(/\s+/g, " ") });
      if (results.length === limit) break;
    }
    return results;
  }

  /** Pin or colour a note by rewriting its frontmatter; same conflict rules as a save. */
  async setMeta(
    path: string,
    changes: { pinned?: boolean; color?: string | null; publish?: boolean; searchable?: boolean; private?: boolean },
  ): Promise<NoteMeta> {
    for (let attempt = 0; ; attempt++) {
      const note = await this.read(path);
      let content = note.content;
      if (changes.pinned !== undefined) content = setFrontmatterKey(content, "pinned", changes.pinned ? "true" : null);
      if (changes.color !== undefined) content = setFrontmatterKey(content, "color", changes.color);
      if (changes.publish !== undefined) content = setFrontmatterKey(content, "publish", changes.publish ? "true" : null);
      if (changes.searchable !== undefined) content = setFrontmatterKey(content, "searchable", changes.searchable ? "true" : null);
      if (changes.private !== undefined) content = setFrontmatterKey(content, "private", changes.private ? "true" : null);
      try {
        return await this.write(note.path, content, note.hash);
      } catch (err) {
        if (err instanceof VaultError && err.status === 409 && attempt === 0) continue;
        throw err;
      }
    }
  }

  async read(path: string, again = true): Promise<Note> {
    path = cleanPath(path, "note");
    try {
      const abs = await this.abs(path);
      const st = await stat(abs);
      if (st.size > MAX_NOTE_BYTES) throw new VaultError(413, "note too large");
      const content = await readFile(abs, "utf8");
      const hash = sha256(content);
      const row = this.db.query<{ hash: string }, [string]>("SELECT hash FROM notes WHERE path = ?").get(path);
      // Renamed or replaced as it was read: indexing that here would forget where the note went, or list the wrong text.
      if (row?.hash !== hash) {
        const now = statSync(abs);
        if (again && (now.mtimeMs !== st.mtimeMs || now.size !== st.size)) return this.read(path, false);
      }
      // Edited outside Sink since the last scan.
      const m = row?.hash === hash ? meta(this.row(path)!) : this.index(path, content, st.size, Math.floor(st.mtimeMs), hash);
      // The next scan will find it indexed already, so this is the only chance to tell anyone. (A save under way here
      // announces itself.)
      if (row && row.hash !== hash && !this.locks.has(path.toLowerCase())) this.emit({ type: "note.updated", path, source: "external" });
      if (m.private && limited()) throw new VaultError(404, "note not found");
      return { ...m, content };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") this.unindex(path);
      fsError(err, "note");
    }
  }

  /**
   * Where the note that was at `path` is now, null if it didn't move or there's nothing the caller may see there. Waits
   * for a move under way: its file is renamed before that's recorded.
   */
  async movedTo(path: string): Promise<string | null> {
    path = path.trim().replace(/^\/+|\/+$/g, "");
    await this.locked(path, async () => {});
    const to = this.db.query<{ path: string }, [string]>("SELECT path FROM moves WHERE old = ?").get(path)?.path;
    // One in the trash is no path `read` takes.
    return to ? this.read(to).then((n) => n.path, () => null) : null;
  }

  // ---- version history

  /**
   * Keeps `content` (what the file held before a write) as a version, unless the last one is under VERSION_GAP_MS
   * old: autosave writes every few seconds while someone types, and one version per sitting is what's useful.
   * Only the newest MAX_VERSIONS per note are kept.
   */
  private snapshot(path: string, content: string, always = false, at = now()) {
    const last = this.db.query<{ at: number }, [string]>("SELECT max(at) AS at FROM versions WHERE path = ?").get(path)?.at;
    // The text being replaced was last written this long ago. Autosave writes every few seconds while someone types;
    // a pause longer than SITTING_GAP_MS means this write starts a new sitting (maybe another device or an
    // assistant), so what was there is worth keeping even if the last version is recent.
    const written = this.db.query<{ mtime: number }, [string]>("SELECT mtime FROM notes WHERE path = ?").get(path)?.mtime ?? 0;
    const newSitting = at - written >= SITTING_GAP_MS;
    if (!always && !newSitting && last && at - last < VERSION_GAP_MS) return;
    // The same text twice in a row isn't a new version.
    const newest = this.db.query<{ content: string }, [string]>("SELECT content FROM versions WHERE path = ? ORDER BY at DESC, id DESC LIMIT 1").get(path);
    if (newest?.content === content) return;
    this.db.query("INSERT INTO versions (path, at, content) VALUES (?, ?, ?)").run(path, at, content);
    this.db
      .query("DELETE FROM versions WHERE path = ? AND id NOT IN (SELECT id FROM versions WHERE path = ? ORDER BY at DESC, id DESC LIMIT ?)")
      .run(path, path, MAX_VERSIONS);
  }

  /** A note's earlier versions, newest first: when, how big, and how it starts. */
  versions(path: string): { id: number; at: number; size: number; preview: string }[] {
    path = cleanPath(path, "note");
    this.hideVersions(path);
    return this.db
      .query<{ id: number; at: number; size: number; preview: string }, [string]>(
        // Enough to get past long frontmatter before taking the words.
        "SELECT id, at, length(content) AS size, substr(content, 1, 4000) AS preview FROM versions WHERE path = ? ORDER BY at DESC, id DESC",
      )
      .all(path)
      .filter((v) => !limited() || !this.versionPrivate(v.id))
      .map((v) => ({
        ...v,
        // Its words, not its title (which every version shares): body lines without headings or list, task,
        // quote and callout markers, run together.
        preview: splitFrontmatter(v.preview)
          .body.split("\n")
          .filter((l) => l.trim() && !/^#{1,6}\s/.test(l))
          .map((l) => l.trim().replace(/^(?:[-*+]\s+(?:\[.\]\s+)?|\d+[.)]\s+|>\s*(?:\[!\w+\][+-]?\s*)?)/, ""))
          .join(" ")
          .slice(0, 160),
      }));
  }

  /** History outlives its note, so a new note at a private one's path mustn't open that one's to assistants. */
  private versionPrivate(id: number) {
    const v = this.db.query<{ path: string; content: string }, [number]>("SELECT path, content FROM versions WHERE id = ?").get(id);
    return !!v && parseNote(v.path, v.content).private;
  }

  /** One earlier version's full text. */
  version(path: string, id: number): { id: number; at: number; content: string } {
    this.hideVersions(cleanPath(path, "note"));
    const v = this.db
      .query<{ id: number; at: number; content: string }, [number, string]>("SELECT id, at, content FROM versions WHERE id = ? AND path = ?")
      .get(id, cleanPath(path, "note"));
    if (!v || (limited() && this.versionPrivate(v.id))) throw new VaultError(404, "no such version");
    return v;
  }

  /** A note's title from the index, without reading the file. */
  title(path: string): string | undefined {
    return this.db.query<{ title: string }, [string]>("SELECT title FROM notes WHERE path = ?").get(path)?.title;
  }

  private row(path: string) {
    return this.db
      .query<Row, [string]>("SELECT path, title, tags, mtime, size, hash, pinned, color, publish, searchable, private FROM notes WHERE path = ?")
      .get(path);
  }

  /**
   * Finds an attachment by vault path or, for `![[name.png]]`, by file name (attachments/ first). `exact`: `ref` is a
   * vault path, and the file at it wins even at the top level (a sync client asking for `diagram.png` means that one).
   */
  resolveFile(ref: string, { exact = false } = {}): string | null {
    const direct = ref.includes("/") || exact ? ref : `${ATTACHMENTS}/${ref}`;
    try {
      const path = cleanPath(direct, "file");
      if (this.files.get(fileKey(path))?.includes(path)) return path;
    } catch {}
    const named = this.files.get(fileKey(ref)) ?? [];
    // `../img/plan.png` and `img/plan.png` are relative to a note: not just any other picture of that name.
    const end = `/${ref.replace(/^(\.{0,2}\/)+/, "").toLowerCase().normalize()}`;
    return named.find((p) => `/${p}`.toLowerCase().normalize().endsWith(end)) ?? named[0] ?? null;
  }

  // ---- writing

  private locks = new Map<string, Promise<unknown>>();
  /**
   * One write at a time per path: the hash check and the rename are separate awaits, so two saves on the same base
   * could otherwise both pass the check and the first be lost. Lower-cased for case-insensitive shares.
   */
  private async locked<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const key = path.toLowerCase();
    const run = (this.locks.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  /** Waits for what's being done to `path` (a rename, say). */
  settled(path: string): Promise<void> {
    return this.locked(path, async () => {});
  }

  /**
   * The locks of all these paths and of the notes in the first when it's a folder: a save under way there would put the
   * folder back with a second copy of its note. Always taken in the same order, so two moves can't wait for each other.
   */
  private lockedAll<T>(paths: [string, ...string[]], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set([...paths, ...this.notesIn(paths[0])].map((p) => p.toLowerCase()))].sort();
    return keys.reduceRight<() => Promise<T>>((next, key) => () => this.locked(key, next), fn)();
  }

  private notesIn(folder: string): string[] {
    return this.db
      .query<{ path: string }, [number, string]>("SELECT path FROM notes WHERE substr(path, 1, ?) = ?")
      .all(chars(folder) + 1, folder + "/")
      .map((r) => r.path);
  }

  /** Moves something out of the trash to the first of `name(0)`, `name(1)`… that's free, and returns that. */
  private async place(rel: string, folder: boolean, name: (n: number) => string): Promise<string> {
    const src = await this.abs(`${TRASH}/${rel}`);
    for (let n = 0; ; n++) {
      const dest = name(n);
      const placed = await this.locked(dest, async () => {
        const abs = await this.abs(dest);
        if (await exists(abs)) return false;
        await mkdir(dirname(abs), { recursive: true });
        await rename(src, abs);
        this.repath(`${TRASH}/${rel}`, dest, folder);
        return true;
      });
      if (placed) return dest;
    }
  }

  /**
   * Saves a note. `baseHash` is the hash the client last read: null means "create, must not exist";
   * a mismatch is a conflict and returns the file as it is now so the client can merge.
   */
  async write(path: string, content: string, baseHash: string | null, opts: { keepVersion?: boolean } = {}): Promise<NoteMeta> {
    path = cleanPath(path, "note");
    return this.locked(path, () => this.writeNote(path, content, baseHash, opts));
  }

  private async writeNote(path: string, content: string, baseHash: string | null, opts: { keepVersion?: boolean }): Promise<NoteMeta> {
    if (Buffer.byteLength(content) > MAX_NOTE_BYTES) throw new VaultError(413, "note too large");
    try {
      const abs = await this.abs(path);
      const bytes = await readFile(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      const current = bytes && bytes.toString("utf8");
      if (current === null && baseHash !== null) throw new VaultError(409, "note was deleted");
      // Before the conflict check, whose 409 would hand back the text.
      if (current !== null && limited() && parseNote(path, current).private)
        throw baseHash === null ? new VaultError(409, "note already exists") : new VaultError(404, "note not found");
      if (current !== null) {
        if (baseHash === null) throw new VaultError(409, "note already exists");
        const hash = sha256(current);
        if (hash !== baseHash || current === content) {
          const st = await stat(abs);
          const m = this.index(path, current, st.size, Math.floor(st.mtimeMs), hash);
          if (hash !== baseHash) throw new VaultError(409, "note changed since it was read", { ...m, content: current });
          return m;
        }
      }
      // Latin-1 or UTF-16: its letters were already lost in reading it, and saving would make that permanent.
      if (bytes && !Buffer.from(current!).equals(bytes)) throw new VaultError(400, "this note isn't UTF-8 text, so Sink can't save it");
      if (assistantWrites.getStore()) {
        const next = parseNote(path, content);
        const was = current === null ? null : parseNote(path, current);
        if ((next.publish && !was?.publish) || (next.searchable && !was?.searchable)) throw new VaultError(403, "not allowed with this token");
        // Embedding a private note's file would make it visible.
        for (const { target } of parseLinks(content))
          if (this.files.get(basename(target))?.some((f) => `/${f.toLowerCase().normalize()}`.endsWith(`/${target}`) && this.isPrivateFile(f)))
            throw new VaultError(403, "not allowed with this token");
      }
      if (current !== null && !isBoard(path)) this.snapshot(path, current, opts.keepVersion);
      await mkdir(dirname(abs), { recursive: true });
      await atomicWrite(abs, content);
      const st = await stat(abs);
      const m = this.index(path, content, st.size, Math.floor(st.mtimeMs));
      // A share (or old path) left by a note that went from here outside Sink isn't this new note's.
      if (current === null) for (const table of ["shares", "moves"]) this.db.query(`DELETE FROM ${table} WHERE path = ?`).run(path);
      this.emit({ type: current === null ? "note.created" : "note.updated", path, source: "sink" });
      return m;
    } catch (err) {
      fsError(err, "note");
    }
  }

  /** New note in `folder` named after its title, numbered if the name is taken (`Title 1.md`, like Obsidian). */
  async create(folder: string, title: string, content: string): Promise<NoteMeta> {
    const dir = folder ? cleanPath(folder, "folder") : "";
    const name = fileNameFor(title);
    for (let n = 0; n < 1000; n++) {
      const path = `${dir ? dir + "/" : ""}${n ? `${name} ${n}` : name}.md`;
      try {
        return await this.write(path, content, null);
      } catch (err) {
        if (!(err instanceof VaultError && err.status === 409)) throw err;
      }
    }
    throw new VaultError(409, "too many notes with that name");
  }

  /**
   * A copy of a note or board beside it, as `Name copy.md` (numbered if taken). It keeps its pin and colour but not
   * `publish`/`searchable`: a copy shouldn't go public just because its original is.
   */
  async duplicate(path: string): Promise<NoteMeta> {
    path = cleanPath(path, "note");
    const { content } = await this.read(path);
    const copy = setFrontmatterKey(setFrontmatterKey(content, "publish", null), "searchable", null);
    const ext = isBoard(path) ? ".excalidraw.md" : ".md";
    const stem = path.slice(0, -ext.length);
    for (let n = 0; n < 1000; n++) {
      try {
        return await this.write(withEnd(stem, ` copy${n ? ` ${n}` : ""}${ext}`), copy, null);
      } catch (err) {
        if (!(err instanceof VaultError && err.status === 409)) throw err;
      }
    }
    throw new VaultError(409, "too many copies of that note");
  }

  /**
   * Refuses a new name no `[[link]]` could reach, as Obsidian does. Only for names
   * people pick: names already in `from`, and folders already there, came from elsewhere and still have to work.
   */
  private linkable(path: string, from = "") {
    const had = from.split("/");
    path.split("/").forEach((name, i, parts) => {
      if (UNLINKABLE.test(name) && !had.includes(name) && !this.folders.has(parts.slice(0, i + 1).join("/")))
        throw new VaultError(400, "names can't contain # ^ [ ] because links to them wouldn't work");
    });
  }

  /** Renames a note or a whole folder. Never overwrites. Links to it are not rewritten (yet). */
  async move(from: string, to: string): Promise<void> {
    from = cleanPath(from, "file");
    to = cleanPath(to, "file");
    this.hide(from);
    if (to === from) return;
    this.linkable(to, from);
    // Embeds by path aren't rewritten, so a moved folder's files could stop counting as a private note's.
    if (limited())
      for (const f of [...this.files.values()].flat())
        if (f.startsWith(from + "/") && this.isPrivateFile(f) && !this.isPrivateFile(to + f.slice(from.length))) throw new VaultError(403, "not allowed with this token");
    let isNote = false;
    let moved = [from];
    try {
      await this.lockedAll([from, to], async () => {
        const [src, dest] = [await this.abs(from), await this.abs(to)];
        const st = await stat(src);
        isNote = st.isFile() && from.toLowerCase().endsWith(".md");
        if (isNote) cleanPath(to, "note");
        // Attachments cannot become notes by moving them; that would skip validation on note creation.
        if (!isNote && !st.isDirectory() && to.toLowerCase().endsWith(".md")) throw new VaultError(400, "only notes can end in .md");
        if (st.isDirectory() && to.startsWith(from + "/")) throw new VaultError(400, "can't move a folder into itself");
        // On a case-insensitive share (SMB, macOS) "shopping.md" -> "Shopping.md" finds the note itself at dest.
        const there = await stat(dest).catch((e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        const sameFile = there && to.toLowerCase() === from.toLowerCase() && there.ino === st.ino && there.dev === st.dev;
        if (there && !sameFile) throw new VaultError(409, "destination already exists");
        await mkdir(dirname(dest), { recursive: true });
        await rename(src, dest);
        if (!isNote)
          moved = this.notesIn(from);
        this.db.transaction(() => {
          // Nothing was at `to` on disk, so a row there is left from a file deleted outside Sink. OR REPLACE would skip
          // the trigger that takes its words out of the search index.
          this.db.query("DELETE FROM notes WHERE path = ? OR substr(path, 1, ?) = ?").run(to, chars(to) + 1, to + "/");
          this.repath(from, to, !isNote, ["notes", "versions", "shares", "moves"]);
          const at = now();
          this.db.query("DELETE FROM moves WHERE at < ?").run(at - MOVES_KEPT_MS);
          for (const old of moved) {
            const path = to + old.slice(from.length);
            this.db.query("DELETE FROM moves WHERE old = ?").run(path);
            this.db.query("INSERT OR REPLACE INTO moves (old, path, at) VALUES (?, ?, ?)").run(old, path, at);
          }
          // Reminders already sent stay sent under the new name (push.ts keys start with the path and a newline).
          for (const { key } of this.db.query<{ key: string }, []>("SELECT key FROM push_sent").all()) {
            const old = key.slice(0, key.indexOf("\n"));
            if (moved.includes(old))
              this.db.query("UPDATE OR REPLACE push_sent SET key = ? WHERE key = ?").run((isNote ? to : to + old.slice(from.length)) + key.slice(old.length), key);
          }
        })();
        // A note with no heading is titled by its file name, and its todos are listed unless it's in Templates. Nothing
        // else would notice: the file itself didn't change.
        const named = isNote && this.title(to) === basename(from).replace(/(\.excalidraw)?\.md$/i, "");
        const template = /^templates(\/|$)/i;
        if (named || template.test(from) !== template.test(to)) {
          for (const old of moved) {
            try {
              const path = to + old.slice(from.length);
              const abs = await this.abs(path);
              const st = await stat(abs);
              this.index(path, await readFile(abs, "utf8"), st.size, Math.floor(st.mtimeMs));
            } catch {}
          }
        }
        if (!isNote) {
          this.folders = new Set([...this.folders].map((f) => (f === from ? to : f.startsWith(from + "/") ? to + f.slice(from.length) : f)));
        }
        for (let d = dirname(to); d !== "."; d = dirname(d)) this.folders.add(d);
        this.refile(from, to);
        for (const old of moved) this.emit({ type: "note.moved", path: isNote ? to : to + old.slice(from.length), from: old, source: "sink" });
      });
    } catch (err) {
      fsError(err, isNote ? "note" : "folder");
    }
    // Links to what moved follow it, as in Obsidian. A failure here leaves a link stale, never the move undone.
    // Private notes that link here are kept up to date too, whoever moved it: the caller never sees them.
    // Read once: a big folder has a great many notes to do this for.
    // In JS: SQLite's lower() leaves non-ASCII letters alone, so `B/Été.md` wouldn't count as another `Été`.
    const notes = this.db
      .query<{ path: string }, []>("SELECT path FROM notes")
      .all()
      .map(({ path }) => ({ path, ref: path.replace(/\.md$/i, "").toLowerCase().normalize() }));
    for (const old of moved) {
      await assistantWrites.exit(() => this.relink(old, isNote ? to : to + old.slice(from.length), notes)).catch((err) =>
        console.warn(`[notes] couldn't update links to ${old}: ${(err as Error).message}`),
      );
    }
  }

  /**
   * History, share links and saved live state follow a note into and out of the trash. Keeping the live document
   * identity lets offline editors sync into the restored copy, without giving it to a new note at the old path.
   * OR REPLACE: stale state left at the destination gives way.
   */
  private repath(from: string, to: string, folder: boolean, tables = ["versions", "shares", "live_docs", "moves"]) {
    // Nothing was at `to`, so a share there is a stale one: what arrives mustn't be public through it. Nor is it the
    // note old paths lead to.
    for (const table of ["shares", "moves"])
      this.db.query(`DELETE FROM ${table} WHERE path = ? OR substr(path, 1, ?) = ?`).run(to, chars(to) + 1, to + "/");
    for (const table of tables) {
      if (!folder) this.db.query(`UPDATE OR REPLACE ${table} SET path = ? WHERE path = ?`).run(to, from);
      else
        this.db
          .query(`UPDATE OR REPLACE ${table} SET path = ? || substr(path, ?) WHERE substr(path, 1, ?) = ?`)
          .run(to, chars(from) + 1, chars(from) + 1, from + "/");
    }
  }

  /** History, share links and live state of something deleted for good. */
  private forget(path: string) {
    for (const table of ["versions", "shares", "live_docs", "moves"])
      this.db.query(`DELETE FROM ${table} WHERE path = ? OR substr(path, 1, ?) = ?`).run(path, chars(path) + 1, path + "/");
  }

  /**
   * After a note moved from `from` to `to`, rewrites links to it in other notes: `[[Folder/Name]]` and markdown
   * links by path always; `[[Name]]` by name only when it was renamed and no other note has its old name (else
   * the link may mean that one). Headings and aliases are kept. Titles used as links are left alone.
   */
  private async relink(from: string, to: string, notes: { path: string; ref: string }[]) {
    const oldFull = from.replace(/\.md$/i, "").toLowerCase().normalize();
    const parts = oldFull.split("/");
    const oldName = parts.at(-1)!;
    const newFull = to.replace(/\.md$/i, "");
    const newName = newFull.split("/").pop()!;
    const renamed = newName.toLowerCase().normalize() !== oldName;
    const refs = parts.map((_, i) => parts.slice(i).join("/"));
    const srcs = this.db
      .query<{ src: string }, string[]>(`SELECT DISTINCT src FROM links WHERE target IN (${refs.map(() => "?").join(", ")})`)
      .all(...refs)
      .map((r) => r.src);
    if (!srcs.length) return;
    const others = notes.filter((n) => n.path !== to).map((n) => n.ref);
    const byName = renamed && !others.some((o) => o.split("/").pop() === oldName);
    // Another note already has the new name: only the path says which one is meant (as in linkMention).
    const taken = others.some((o) => o.split("/").pop() === newName.toLowerCase().normalize());
    const newRef = byName && taken ? newFull : newName;
    const wikiFull = UNLINKABLE.test(newFull) && !taken ? newName : newFull;
    for (const src of srcs) {
      try {
        const note = await this.read(src);
        const next = rewriteLinks(note.content, { oldFull, oldName, newFull, newName: newRef, wikiFull, byName, others });
        if (next !== note.content) await this.write(src, next, note.hash);
      } catch (err) {
        console.warn(`[notes] couldn't update links to ${from} in ${src}: ${(err as Error).message}`);
      }
    }
  }

  /** Has what's typed live in a note (or a folder's notes) written first, so it goes to the trash with it. */
  beforeTrash?: (path: string) => Promise<void>;

  /** A sync deletion shares the save lock so a newer write can't slip between the hash check and rename. */
  async trash(path: string, baseHash?: string): Promise<{ trashed_to: string }> {
    path = cleanPath(path, "file");
    await this.beforeTrash?.(path);
    // One at a time: two could pick the same free name in the trash.
    return this.lockedAll([path, TRASH], () => this.trashNow(path, baseHash));
  }

  private async trashNow(path: string, baseHash?: string): Promise<{ trashed_to: string }> {
    this.hide(path);
    let isNote = false;
    let dest = `${TRASH}/${path}`;
    try {
      const src = await this.abs(path);
      await this.abs(TRASH);
      const file = (await stat(src)).isFile();
      isNote = file && path.toLowerCase().endsWith(".md");
      if (baseHash !== undefined) {
        if (!file) throw new VaultError(409, "no longer a file");
        // Read from disk: another app may have changed the file since the last scan.
        const hash = isNote ? (await this.read(path)).hash : sha256(await this.readFile(path));
        if (hash !== baseHash) {
          this.hashes.delete(path);
          throw new VaultError(409, "file changed since it was read");
        }
      }
      // A numbered copy must still be recognised as a PDF or a board when listing and restoring it.
      const ext = !file ? "" : isBoard(path) ? path.slice(-".excalidraw.md".length) : extname(path);
      for (let n = 1; await exists(join(this.dir, dest)); n++) {
        dest = withEnd(`${TRASH}/${path.slice(0, path.length - ext.length)}`, ` ${n}${ext}`);
      }
      // Inside the vault even if something in .trash is a symlink (a sync tool or another app could have put one there).
      await this.abs(dirname(dest));
      await mkdir(dirname(join(this.dir, dest)), { recursive: true });
      await this.abs(dirname(dest));
      await rename(src, join(this.dir, dest));
    } catch (err) {
      fsError(err, isNote ? "note" : "folder");
    }
    const gone = isNote
      ? [path]
      : this.notesIn(path);
    this.db.query("INSERT OR REPLACE INTO trash (path, original, at) VALUES (?, ?, ?)").run(dest.slice(TRASH.length + 1), path, now());
    this.repath(path, dest, !isNote);
    this.refile(path);
    for (const p of gone) this.emit({ type: "note.deleted", path: p, source: "sink" });
    if (isNote) this.unindex(path);
    else {
      this.db.query("DELETE FROM notes WHERE substr(path, 1, ?) = ?").run(chars(path) + 1, path + "/");
      for (const f of this.folders) if (f === path || f.startsWith(path + "/")) this.folders.delete(f);
    }
    return { trashed_to: dest };
  }

  // ---- trash

  private trashRows() {
    return this.db.query<TrashRow, []>("SELECT path, original, at FROM trash").all();
  }

  /** A path inside the trash from a client, with or without the `.trash/` prefix. */
  private trashPath(raw: string): string {
    return cleanPath(raw.trim().replace(/^\/*\.trash\//, ""), "file");
  }

  /**
   * Every note in `.trash/`, newest deletion first. Notes Obsidian trashed are listed too (dated by ctime). A folder
   * trashed with no notes in it to stand for it (only pictures, say) is an entry of its own.
   */
  async listTrash(): Promise<TrashedNote[]> {
    const rows = this.trashRows();
    const out: TrashedNote[] = [];
    const withNotes = new Set<string>();
    const others = new Map<string, { files: number; size: number; private: boolean }>();
    const walk = async (rel: string) => {
      const entries = await readdir(join(this.dir, TRASH, rel), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [];
        throw err;
      });
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path);
        if (!e.isFile()) continue;
        const from = trashOrigin(rows, path);
        if (!/\.(md|pdf(?: \d+)?)$/i.test(e.name)) {
          if (!from || from.row === path) continue;
          const o = others.get(from.row) ?? { files: 0, size: 0, private: false };
          o.files++;
          o.size += (await stat(join(this.dir, TRASH, path)).catch(vanished))?.size ?? 0;
          o.private ||= this.isPrivateFile(from.original);
          others.set(from.row, o);
          continue;
        }
        if (from) withNotes.add(from.row);
        const original = from?.original ?? path;
        const pdf = /\.pdf$/i.test(original);
        if (!pdf && !/\.md$/i.test(path)) continue;
        try {
          cleanPath(path, "file");
        } catch {
          continue;
        }
        const abs = join(this.dir, TRASH, path);
        const st = await stat(abs).catch(vanished);
        const content = !st ? undefined : pdf || st.size > MAX_NOTE_BYTES ? "" : await readFile(abs, "utf8").catch(vanished);
        if (!st || content === undefined) continue;
        const { title, body, private: secret } = pdf ? { title: basename(original, extname(original)), body: "", private: this.isPrivateFile(original) } : parseNote(original, content);
        if (secret && limited()) continue;
        out.push({
          path,
          original,
          title,
          excerpt: isBoard(original) ? "" : cardText(body, title).slice(0, 200),
          deleted_at: from?.at ?? Math.floor(st.ctimeMs),
          size: st.size,
          ...(from && from.row !== path && { folder: from.row }),
        });
      }
    };
    try {
      await this.abs(TRASH);
      await walk("");
    } catch (err) {
      fsError(err, "trash");
    }
    for (const { path, original, at } of rows) {
      const o = others.get(path);
      if (!o || withNotes.has(path) || (o.private && limited())) continue;
      out.push({ path, original, title: basename(original), excerpt: o.files === 1 ? "1 file" : `${o.files} files`, deleted_at: at, size: o.size });
    }
    return out.sort((a, b) => b.deleted_at - a.deleted_at);
  }

  /**
   * Puts a whole trashed folder back where it was (numbered if that name is taken now), indexing every note in it.
   * Returns the folder's path.
   */
  private async restoreFolder(rel: string): Promise<{ path: string; notes: number }> {
    const from = trashOrigin(this.trashRows(), rel);
    const original = cleanPath(from?.original ?? rel, "folder");
    let dest = original;
    const restored: string[] = [];
    const files: string[] = [];
    try {
      const src = await this.abs(`${TRASH}/${rel}`);
      if (!(await stat(src)).isDirectory()) throw new VaultError(400, "not a folder");
      // Restoring a published note publishes it again, which an assistant may not do. And a private note's file could
      // come back under another path, where it wouldn't be known as one.
      if (limited()) {
        for (const e of await readdir(src, { recursive: true, withFileTypes: true })) {
          if (this.isPrivateFile(original + join(e.parentPath, e.name).slice(src.length))) throw new VaultError(403, "not allowed with this token");
          if (!e.isFile() || !e.name.toLowerCase().endsWith(".md")) continue;
          const was = parseNote(e.name, await readFile(join(e.parentPath, e.name), "utf8"));
          if (was.publish || was.searchable) throw new VaultError(403, "not allowed with this token");
        }
      }
      dest = await this.place(rel, true, (n) => (n ? withEnd(original, ` ${n}`) : original));
      // Notes trashed later into this folder came back with it: their own rows would purge whatever is there next.
      this.db.query("DELETE FROM trash WHERE substr(path, 1, ?) = ?").run(chars(rel) + 1, rel + "/");
      await this.tidyTrash(dirname(rel), from?.row);
      // Index what came back, the way a scan would, but as Sink's own change.
      const walk = async (folder: string) => {
        this.folders.add(folder);
        for (const e of await readdir(await this.abs(folder), { withFileTypes: true })) {
          if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
          const path = `${folder}/${e.name}`;
          if (e.isDirectory()) await walk(path);
          else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
            const abs = await this.abs(path);
            const st = await stat(abs);
            if (st.size > MAX_NOTE_BYTES) continue;
            this.index(path, await readFile(abs, "utf8"), st.size, Math.floor(st.mtimeMs));
            restored.push(path);
          } else if (e.isFile()) files.push(path);
        }
      };
      await walk(dest);
      for (let d = dirname(dest); d !== "."; d = dirname(d)) this.folders.add(d);
    } catch (err) {
      fsError(err, "folder");
    }
    for (const path of files) {
      this.keepPrivate(original + path.slice(dest.length), path);
      this.addFile(path);
    }
    if (files.length) void this.indexAttachments().catch(() => {});
    for (const path of files) if (isDocument(path)) this.emit({ type: "file.changed", path, source: "sink" });
    for (const path of restored) this.emit({ type: "note.created", path, source: "sink" });
    return { path: dest, notes: restored.length };
  }

  /** Puts a trashed note or folder back where it was (numbered if that name is taken now). */
  async restore(trashPath: string): Promise<NoteMeta | DocMeta | { path: string; notes: number }> {
    const rel = this.trashPath(trashPath);
    try {
      const src = await this.abs(`${TRASH}/${rel}`);
      if ((await stat(src)).isDirectory()) return this.restoreFolder(rel);
      // Earlier versions put the number after the extension (`Plan.pdf 1`). Use the recorded name.
      const from = trashOrigin(this.trashRows(), rel);
      const pdf = /\.pdf$/i.test(from?.original ?? rel);
      if (!pdf) cleanPath(rel, "note");
      if (pdf && this.fileHidden(from?.original ?? rel)) throw new VaultError(404, "file not found");
      if (!pdf && limited()) {
        const was = parseNote(rel, await readFile(src, "utf8"));
        if (was.private) throw new VaultError(404, "note not found");
        if (was.publish || was.searchable) throw new VaultError(403, "not allowed with this token");
      }
      const original = cleanPath(from?.original ?? rel, pdf ? "file" : "note");
      const ext = pdf ? extname(original) : original.toLowerCase().endsWith(".excalidraw.md") ? ".excalidraw.md" : ".md";
      const stem = original.slice(0, -ext.length);
      const dest = await this.place(rel, false, (n) => (n ? withEnd(stem, ` ${n}${ext}`) : original));
      await this.tidyTrash(dirname(rel), from?.row);
      if (pdf) {
        this.keepPrivate(original, dest);
        this.addFile(dest);
        for (let d = dirname(dest); d !== "."; d = dirname(d)) this.folders.add(d);
        void this.indexAttachments().catch(() => {});
        if (isDocument(dest)) this.emit({ type: "file.changed", path: dest, source: "sink" });
        const st = await stat(await this.abs(dest));
        return { path: dest, title: basename(dest, ext), mtime: Math.floor(st.mtimeMs), size: st.size, excerpt: "" };
      }
      const content = await readFile(await this.abs(dest), "utf8");
      const st = await stat(await this.abs(dest));
      const m = this.index(dest, content, st.size, Math.floor(st.mtimeMs));
      this.emit({ type: "note.created", path: dest, source: "sink" });
      return m;
    } catch (err) {
      fsError(err, "note");
    }
  }

  /** Deletes one trashed note, PDF or folder for good. */
  async deleteForever(trashPath: string): Promise<void> {
    const rel = this.trashPath(trashPath);
    const rows = this.trashRows();
    const from = trashOrigin(rows, rel);
    if (from?.row === rel && (await stat(await this.abs(`${TRASH}/${rel}`)).catch(() => null))?.isDirectory())
      return this.removeTrashed(rel, rows.map((r) => r.path).filter((p) => p.startsWith(rel + "/"))).catch((err) => fsError(err, "folder"));
    if (!/\.pdf$/i.test(from?.original ?? rel)) cleanPath(rel, "note");
    try {
      const abs = await this.abs(`${TRASH}/${rel}`);
      await stat(abs);
      await rm(abs);
    } catch (err) {
      fsError(err, "note");
    }
    this.forget(`${TRASH}/${rel}`);
    await this.tidyTrash(dirname(rel), from?.row);
  }

  /** Empties `.trash/` completely, including anything Obsidian put there. */
  async emptyTrash(): Promise<void> {
    try {
      const root = await this.abs(TRASH);
      for (const e of await readdir(root).catch(() => [] as string[])) await rm(join(root, e), { recursive: true, force: true });
    } catch (err) {
      fsError(err, "trash");
    }
    this.db.query("DELETE FROM trash").run();
    this.forget(TRASH);
  }

  /** Deletes what Sink trashed more than `days` ago. Things Obsidian or a person put in .trash/ are left alone. */
  async purgeTrash(days: number, at = now()): Promise<number> {
    if (days <= 0) return 0;
    const cutoff = at - days * 24 * 60 * 60 * 1000;
    // History of notes deleted outside Sink (gone from the index, not in the trash) for as long as the trash keeps
    // things, counted from when the note was first found gone.
    this.db.query("DELETE FROM missing WHERE path IN (SELECT path FROM notes) OR path NOT IN (SELECT path FROM versions)").run();
    this.db
      .query("INSERT OR IGNORE INTO missing SELECT DISTINCT path, ? FROM versions WHERE path NOT IN (SELECT path FROM notes) AND substr(path, 1, ?) != ?")
      .run(at, TRASH.length + 1, TRASH + "/");
    this.db.query("DELETE FROM versions WHERE path IN (SELECT path FROM missing WHERE at < ?)").run(cutoff);
    const old = this.db.query<{ path: string }, [number]>("SELECT path FROM trash WHERE at < ?").all(cutoff);
    let purged = 0;
    for (const { path } of old) {
      try {
        // A note trashed later from the same folder lands inside this one's trash folder, and isn't due yet.
        const keep = this.db
          .query<{ path: string }, [number, string, number]>("SELECT path FROM trash WHERE substr(path, 1, ?) = ? AND at >= ?")
          .all(chars(path) + 1, path + "/", cutoff)
          .map((r) => r.path);
        if (await exists(await this.abs(`${TRASH}/${path}`))) purged++;
        await this.removeTrashed(path, keep);
      } catch (err) {
        console.warn(`[notes] couldn't purge .trash/${path}: ${(err as Error).message}`);
      }
    }
    return purged;
  }

  /** Deletes the trashed `path` and its row, but not the trashed paths in `keep`, which landed inside it later. */
  private async removeTrashed(path: string, keep: string[]) {
    const abs = await this.abs(`${TRASH}/${path}`);
    if (keep.length) {
      await this.rmExcept(abs, path, keep);
      this.db.query("DELETE FROM trash WHERE path = ?").run(path);
      return;
    }
    await rm(abs, { recursive: true, force: true });
    this.forget(`${TRASH}/${path}`);
    await this.tidyTrash(dirname(path), path);
  }

  /**
   * Removes folders left empty in the trash, from `rel` up (never .trash itself), then forgets `row` (the trashed
   * note or folder a change came from) once nothing of it is left.
   */
  /** Removes everything in the trashed folder `abs` (`.trash/rel`) but the trashed paths in `keep` and the folders above them. */
  private async rmExcept(abs: string, rel: string, keep: string[]) {
    for (const entry of await readdir(abs)) {
      const child = `${rel}/${entry}`;
      if (keep.includes(child)) continue;
      if (keep.some((k) => k.startsWith(child + "/"))) await this.rmExcept(join(abs, entry), child, keep);
      else {
        await rm(join(abs, entry), { recursive: true, force: true });
        this.forget(`${TRASH}/${child}`);
      }
    }
  }

  private async tidyTrash(rel: string, row?: string) {
    for (let d = rel; d && d !== "."; d = dirname(d)) {
      try {
        await rmdir(join(this.dir, TRASH, d));
      } catch {
        break;
      }
    }
    if (row && !(await exists(join(this.dir, TRASH, row)))) this.db.query("DELETE FROM trash WHERE path = ?").run(row);
  }

  /** A private note's file stays private where it goes: the note's embed still says the old path. */
  private keepPrivate(from: string, to: string) {
    if (this.isPrivateFile(from) && !this.isPrivateFile(to))
      this.db.query("INSERT OR IGNORE INTO private_files (target) VALUES (?)").run(to.toLowerCase().normalize());
  }

  /** Keeps the embed lookup in step with a file or folder that moved to `to`, or (with no `to`) went to the trash. */
  private refile(from: string, to?: string) {
    const files = new Map<string, string[]>();
    // The next scan sees the new paths as already indexed. Notify other devices here, even for
    // folders containing only PDFs, where there won't be any note events to refresh the grid.
    const documents = new Set<string>();
    const moved: [from: string, to: string, name: string][] = [];
    if (isDocument(from) || (to && isDocument(to))) documents.add(to ?? from);
    for (const p of [...this.files.values()].flat()) {
      const next = p === from || p.startsWith(from + "/") ? (to === undefined ? null : to + p.slice(from.length)) : p;
      if (next !== p && (isDocument(p) || (next && isDocument(next)))) documents.add(next ?? p);
      if (next === null) continue;
      const key = fileKey(next);
      files.set(key, [...(files.get(key) ?? []), next]);
      if (next !== p) {
        moved.push([p, next, key]);
        this.keepPrivate(p, next);
      }
    }
    // Its text goes with it: reading it again waits for a scan, and takes seconds a photo.
    this.db.transaction(() => {
      for (const [old, path, name] of moved) {
        this.db.query("DELETE FROM attachment_text WHERE path = ?").run(path);
        this.db.query("UPDATE attachment_text SET path = ?, name = ?, lpath = ? WHERE path = ?").run(path, name, path.toLowerCase().normalize(), old);
      }
    })();
    this.files = files;
    this.docStats.clear();
    for (const path of documents) this.emit({ type: "file.changed", path, source: "sink" });
  }

  async createFolder(path: string): Promise<string> {
    path = cleanPath(path, "folder");
    this.linkable(path);
    try {
      await mkdir(await this.abs(path), { recursive: true });
    } catch (err) {
      fsError(err, "folder");
    }
    for (let d = path; d !== "."; d = dirname(d)) this.folders.add(d);
    return path;
  }

  /** Stores an uploaded file in `folder` (attachments/ unless given; "" the top level) under a free name. Returns its vault path. */
  async saveAttachment(name: string, bytes: Uint8Array, folder = ATTACHMENTS): Promise<string> {
    if (folder) folder = cleanPath(folder, "folder");
    const ext = extname(name).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 10);
    // A note arriving this way would skip the checks on saving notes (an assistant's token can't publish one, say).
    if (ext === ".md") throw new VaultError(400, "notes can't be uploaded as attachments");
    const stem = fileNameFor(basename(name, extname(name))).slice(0, 80);
    try {
      if (folder) await mkdir(await this.abs(folder), { recursive: true });
      for (let n = 0; n < 1000; n++) {
        const path = `${folder ? folder + "/" : ""}${n ? `${stem} ${n}` : stem}${ext}`;
        try {
          await writeFile(join(this.dir, path), bytes, { flag: "wx" });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw err;
        }
        this.addFile(path);
        for (let d = folder; d && d !== "."; d = dirname(d)) this.folders.add(d);
        void this.indexAttachments().catch(() => {});
        if (isDocument(path)) this.emit({ type: "file.changed", path, source: "sink" });
        return path;
      }
    } catch (err) {
      fsError(err, "attachment");
    }
    throw new VaultError(409, "too many attachments with that name");
  }

  private addFile(path: string) {
    this.docStats.delete(path);
    const key = fileKey(path);
    if (!this.files.get(key)?.includes(path)) this.files.set(key, [...(this.files.get(key) ?? []), path]);
  }

  /**
   * Saves a file at `path` (not a note: those have `write`). Like a note save, `baseHash` is the hash the client last
   * saw, null meaning "create, must not exist"; a mismatch is a conflict and says what's there now.
   */
  async writeFile(path: string, bytes: Uint8Array, baseHash: string | null): Promise<FileMeta> {
    path = cleanPath(path, "file");
    if (path.toLowerCase().endsWith(".md")) throw new VaultError(400, "notes are saved through the notes routes");
    return this.locked(path, () => this.writeFileNow(path, bytes, baseHash));
  }

  private async writeFileNow(path: string, bytes: Uint8Array, baseHash: string | null): Promise<FileMeta> {
    const abs = await this.abs(path);
    try {
      const current = await readFile(abs).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (current === null && baseHash !== null) throw new VaultError(409, "file was deleted");
      if (current !== null) {
        if (baseHash === null) throw new VaultError(409, "file already exists");
        const hash = sha256(current);
        const st = await stat(abs);
        const here = { path, mtime: Math.floor(st.mtimeMs), size: st.size, hash };
        if (hash !== baseHash) throw new VaultError(409, "file changed since it was read", here);
        if (Buffer.compare(current, bytes) === 0) return here;
      }
      await mkdir(dirname(abs), { recursive: true });
      await atomicWrite(abs, bytes);
      const st = await stat(abs);
      const m = { path, mtime: Math.floor(st.mtimeMs), size: st.size, hash: sha256(bytes) };
      this.hashes.set(path, m);
      this.addFile(path);
      for (let d = dirname(path); d !== "."; d = dirname(d)) this.folders.add(d);
      if (isDocument(path)) {
        void this.indexAttachments().catch(() => {});
        this.emit({ type: "file.changed", path, source: "sink" });
      }
      return m;
    } catch (err) {
      fsError(err, "file");
    }
  }

  /**
   * Every file in the vault (notes, attachments, anything else), for an export. Hidden folders (.trash, .obsidian)
   * and symlinks are left out, as the scan leaves them. What Sink isn't let read is named in `unreadable`.
   */
  async *allFiles(unreadable: string[]): AsyncGenerator<{ path: string; data: Uint8Array; mtime: Date }> {
    const walk = async function* (this: Vault, rel: string): AsyncGenerator<{ path: string; data: Uint8Array; mtime: Date }> {
      const entries = await readdir(rel ? join(this.dir, rel) : this.dir, { withFileTypes: true }).catch(rel ? skipped(rel, unreadable) : undefined);
      for (const e of entries ?? []) {
        if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) yield* walk.call(this, path);
        else if (e.isFile()) {
          const abs = join(this.dir, path);
          const st = await stat(abs).catch(skipped(path, unreadable));
          const data = st && (await readFile(abs).catch(skipped(path, unreadable)));
          if (data) yield { path, data, mtime: st.mtime };
        }
      }
    };
    yield* walk.call(this, "");
  }

  /** Page one of a document (see isDocument) as a JPEG, kept per version so a grid of cards renders each once. */
  async thumbnail(path: string): Promise<Uint8Array | null> {
    path = cleanPath(path, "file");
    if (!isDocument(path) || this.resolveFile(path, { exact: true }) !== path || this.fileHidden(path)) throw new VaultError(404, "file not found");
    const abs = await this.abs(path);
    const st = await stat(abs).catch((err) => fsError(err, "file"));
    const key = `${path}:${st.mtimeMs}:${st.size}`;
    let thumb = this.thumbs.get(key);
    if (!thumb) {
      thumb = this.thumbnailer(abs);
      this.thumbs.set(key, thumb);
      if (this.thumbs.size > 200) this.thumbs.delete(this.thumbs.keys().next().value!);
    }
    return thumb;
  }

  async readFile(path: string): Promise<Uint8Array> {
    path = cleanPath(path, "file");
    if (this.fileHidden(path)) throw new VaultError(404, "file not found");
    try {
      return await readFile(await this.abs(path));
    } catch (err) {
      fsError(err, "file");
    }
  }
}

/**
 * What changed in the vault, for plugins. `source` says whether Sink made the change or a scan found it
 * (Obsidian, Syncthing, a file manager).
 */
export type VaultEvent = (
  | { type: "note.created" | "note.updated" | "note.deleted"; path: string; source: "sink" | "external" }
  | { type: "note.moved"; path: string; from: string; source: "sink" }
  /** A document (a PDF in a folder) was added, moved, replaced or removed. */
  | { type: "file.changed"; path: string; source: "sink" | "external" }
  | { type: "todo.done" | "todo.undone"; path: string; text: string; source: "sink" }
) & { private?: boolean };

export type ScanResult = { added: number; updated: number; removed: number; notes: number };

const meta = ({ excerpt: _, snippet: __, ...r }: Row & { excerpt?: string; snippet?: string }): NoteMeta => ({
  ...r,
  tags: JSON.parse(r.tags) as string[],
  pinned: r.pinned === 1,
  publish: r.publish === 1,
  searchable: r.searchable === 1,
  private: r.private === 1,
});
type TrashRow = { path: string; original: string; at: number };

/** Where a note in the trash came from: its own row, or the row of the folder it was trashed with. */
function trashOrigin(rows: TrashRow[], rel: string): { row: string; original: string; at: number } | null {
  // Its own row first, else the innermost folder: a note trashed later can land inside a folder trashed earlier.
  const r = rows.find((r) => r.path === rel) ?? rows.filter((r) => rel.startsWith(r.path + "/")).sort((a, b) => b.path.length - a.path.length)[0];
  return r ? { row: r.path, original: r.original + rel.slice(r.path.length), at: r.at } : null;
}

const exists = (abs: string) =>
  stat(abs).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return false;
      throw err;
    },
  );

/** For a walk's `.catch`: a file or folder gone since it was listed (a sync tool or an editor at work) is skipped. */
const vanished = (err: NodeJS.ErrnoException): undefined => {
  if (err.code !== "ENOENT") throw err;
};

const isDenied = (err: NodeJS.ErrnoException) => err.code === "EACCES" || err.code === "EPERM";
/** The same, and one Sink isn't let read is added to `unreadable`, if the caller can say so. */
const skipped = (path: string, unreadable?: string[]) => (err: NodeJS.ErrnoException) =>
  unreadable && isDenied(err) ? void unreadable.push(path) : vanished(err);

/** What `![[embeds]]` find a file by: its name, in any case and however its accents are encoded (macOS splits them). */
const fileKey = (path: string) => basename(path).toLowerCase().normalize();

/** Temp file beside the target, then rename: a crash, a power cut or a NAS drop never leaves half a note. */
async function atomicWrite(abs: string, content: string | Uint8Array) {
  // Not named after the note: with that added, a long name would pass the file system's limit.
  const tmp = join(dirname(abs), `.${crypto.randomUUID()}.sink-tmp`);
  try {
    await writeFile(tmp, content, { encoding: "utf8", flush: true });
    await rename(tmp, abs);
    // The new name reaches the disk with the folder. Not every share can do that.
    const dir = await open(dirname(abs), "r").catch(() => null);
    await dir?.sync().catch(() => {});
    await dir?.close();
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
