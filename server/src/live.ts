import type { Server, ServerWebSocket } from "bun";
import diff from "fast-diff";
import type { Context } from "hono";
import * as Y from "yjs";
import { assistantWrites, cleanPath, isBoard, MAX_NOTE_BYTES, splitFrontmatter, VaultError, type Note, type NoteMeta, type Vault, type VaultEvent } from "./notes";

/**
 * Live co-editing: everyone with a note open (signed in, or through an editable share link) edits one copy of it held
 * here, and sees the others' typing and cursors as it happens.
 *
 * Each open note is a Room holding a Yjs document (a CRDT: concurrent edits merge the same way everywhere, whatever
 * order they arrive in). Clients keep their own copy and swap updates with the room over a WebSocket, so a client that
 * was offline or reconnecting just syncs what each side is missing; nothing is rebased or replayed by hand.
 *
 * The file is still the truth. The room writes it a moment after typing stops, with the hash it last wrote (so the
 * usual conflict check holds). A change made elsewhere (Obsidian, the phone, an assistant, a scan) is merged into the
 * room as an edit made on top of the file the room last wrote, so it lands among the room's own changes rather than
 * over them. The room's state is kept in the database along with the hash of the file it matches: after a restart,
 * clients still holding the old document sync into it instead of starting over (which would duplicate their text).
 *
 * Share links see the body only (frontmatter can hold things not meant for readers), so they get a second document
 * holding just the body, kept in step with the first both ways. A share client's change is checked like an editable
 * share's PUT: it can't add properties or embeds, and one that tries is undone. The two documents hold the same typing
 * under different identities, so what goes from one to the other is on disk, in the database, before anyone is told of it: after a
 * crash or a power cut both come back with it, and clients sending theirs again add nothing.
 */

/** How long typing has to pause before the room writes the file. */
const SAVE_DELAY_MS = 1000;
/** How long typing that never pauses can keep the room from writing. */
const MAX_SAVE_WAIT_MS = 10_000;
/** How often a shared note's changes are put on disk, and so passed on, at most: each time waits for the disk. */
const LOG_EVERY_MS = 50;
/** How long to wait when they couldn't be: a full disk, say. */
const LOG_RETRY_MS = 2000;
/** How long a room with nobody in it stays open, so a quick reload picks up where it was. */
const IDLE_CLOSE_MS = 30_000;
const MAX_PEERS = 50;
/** Messages a connection may send per 10s (typing fast is a few dozen a second at most). */
const MAX_MESSAGES = 1500;
/** Cursor colours, in the order people join. Readable on light and dark backgrounds. */
const COLORS = ["#e8710a", "#1a73e8", "#d01884", "#188038", "#9334e6", "#c5221f", "#007b83", "#b06000"];

/** Binary messages: a type byte, then a Yjs state vector (step 1) or update (step 2, update). */
export const SYNC_STEP1 = 0;
export const SYNC_STEP2 = 1;
export const UPDATE = 2;
const ACK = JSON.stringify({ t: "ack" });
const CANT_SAVE = JSON.stringify({ t: "status", error: "Can't save, retrying" });

/** Where a change came from, besides a client: the file changed elsewhere, the other view's document, or an undo of a refused change. */
const FILE = Symbol("file");
const BRIDGE = Symbol("bridge");
const REVERT = Symbol("revert");

export type LiveView = "full" | "body";
type Cursor = { anchor: unknown; head: unknown };
/** A saved document: its identity, and its Yjs state. */
type Saved = { guid: string; state: Uint8Array };
type Stored = Saved & { hash: string; body: Saved | null; hidden: number | null };
type Logged = { id: number; state: Uint8Array | null; body_state: Uint8Array | null };
type Delta = ({ retain: number } | { insert: string } | { delete: number })[];

export type Peer = {
  conn: string;
  /** Who it is, for the version history: `owner:<subject>` or `share:<id>:<name>`. */
  principal: string;
  name: string;
  color: string;
  view: LiveView;
  editor: boolean;
  /** Yjs relative positions in the peer's own document. */
  cursor: Cursor | null;
  /** Checks a share client's change: an error message, or null if it may go in. */
  allow?: (before: string, after: string, hidden: number) => string | null;
  /** Where in `after` the parts are that make `allow` refuse it, if it's down to parts. */
  notAllowed?: (before: string, after: string) => [from: number, to: number][];
  shareId?: string;
  onEdit?: () => void;
  budget: { start: number; count: number };
  send: (data: string | Uint8Array) => void;
  close: () => void;
};
export type PeerInit = Omit<Peer, "conn" | "color" | "cursor" | "budget">;

export class LiveError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 503,
    message: string,
  ) {
    super(message);
  }
}

/** The editor's documents always use \n; so does the room, and so do its writes. */
const normalize = (s: string) => s.replace(/\r\n?/g, "\n");
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
const textOf = (doc: Y.Doc) => doc.getText("t");
const frame = (type: number, payload: Uint8Array) => {
  const out = new Uint8Array(payload.length + 1);
  out[0] = type;
  out.set(payload, 1);
  return out;
};

/** Where the body starts: the length of the frontmatter block, if there is one. */
export function frontmatterLength(s: string): number {
  return s.length - splitFrontmatter(s).body.length;
}

/** Properties whose closing `---` was joined to the line after it: still not for a share link's visitors. */
const JOINED = /^\uFEFF?---\r?\n(?=[\w-]+:)[\s\S]*?\n---/;
/** How much of the start of a note its share link leaves out, going by the text alone. */
const hiddenIn = (s: string) => frontmatterLength(s) || (JOINED.exec(s)?.[0].length ?? 0);

/** Whether `text` still has something of the properties in `block`: how they start or end, or a line of them. */
function keepsSome(text: string, block: string): boolean {
  let start = 0;
  while (start < text.length && text[start] === block[start]) start++;
  let end = 0;
  while (end < text.length && end < block.length && text[text.length - 1 - end] === block[block.length - 1 - end]) end++;
  if (block.slice(0, start).replace(/^\uFEFF?-{0,3}/, "").trim() || block.slice(block.length - end).replace(/-{0,3}[ \t]*\n?$/, "").trim()) return true;
  const lines = new Set(text.split("\n").map((l) => l.trim()));
  return block.split("\n").some((l) => /[^\s-]/.test(l) && lines.has(l.trim()));
}
const indexOf = (pos: Y.RelativePosition | null, doc: Y.Doc) => (pos && Y.createAbsolutePositionFromRelativePosition(pos, doc)?.index) ?? 0;

/** Where the last block of properties in `text` ends, or 0. Whatever was typed where it went in can be before its first `---`. */
function blockWithin(text: string): number {
  let [at, end] = [0, 0];
  let [open, keys] = [false, false];
  for (const line of text.split(/(?<=\n)/)) {
    at += line.length;
    if (open && keys && /^---[ \t]*\n?$/.test(line)) [end, open] = [at, false];
    else if (/---\n$/.test(line)) [open, keys] = [true, false];
    else if (/^[^\s:]+:\s/.test(line)) keys = true;
    else if (!PROPERTY_LINES.test(line)) open = false;
  }
  return end;
}

/** Lines that could be properties, the `---` that closes them, or one half typed. */
const PROPERTY_LINES = /^(?:[ \t]*\n|-{1,3}[ \t]*\n|[^\s:]+:(?:[ \t].*)?\n|[ \t]+\S.*\n|- .*\n)*(?:-{1,3}[ \t]*)?$/;

/** How much a comparison may cost, in squared characters (under 100 ms): beyond it a changed stretch is replaced whole. */
const DIFF_BUDGET = 4_000_000;
/** What a long text is lined up by before its letters are compared: the lines both have, then the words. */
const LANDMARKS = [/[^\n]+/g, /[\p{L}\p{N}]+/gu];

/**
 * A character diff of `a` and `b`, in time that stays reasonable however different they are: fast-diff's grows with the
 * square of what changed, and the server does nothing else meanwhile. A long change is split at the lines, then the words, that
 * appear once in both, and only the stretches between them are compared letter by letter. (web/src/live.js has the same.)
 */
function diffText(a: string, b: string): [number, string][] {
  const out: [number, string][] = [];
  let budget = DIFF_BUDGET;
  const push = (op: number, text: string) => {
    if (text) out.push([op, text]);
  };
  const compare = (a: string, b: string, level: number) => {
    let start = 0;
    let end = 0;
    const shorter = Math.min(a.length, b.length);
    while (start < shorter && a[start] === b[start]) start++;
    if (/[\ud800-\udbff]/.test(a[start - 1] ?? "")) start--;
    while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    if (end && /[\udc00-\udfff]/.test(a[a.length - end]!)) end--;
    push(diff.EQUAL, a.slice(0, start));
    const [from, to] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
    const cost = (from.length + to.length) ** 2;
    if (from && to && cost <= budget) {
      budget -= cost;
      out.push(...diff(from, to));
    } else if (from && to && level < LANDMARKS.length) {
      let [i, j] = [0, 0];
      for (const [x, y, length] of landmarks(from, to, LANDMARKS[level]!)) {
        compare(from.slice(i, x), to.slice(j, y), level + 1);
        push(diff.EQUAL, from.slice(x, x + length));
        [i, j] = [x + length, y + length];
      }
      compare(from.slice(i), to.slice(j), level + 1);
    } else {
      push(diff.DELETE, from);
      push(diff.INSERT, to);
    }
    push(diff.EQUAL, a.slice(a.length - end));
  };
  compare(a, b, 0);
  return out;
}

/** The pieces found exactly once in both texts, as many as come in the same order: [where in `a`, where in `b`, length]. */
function landmarks(a: string, b: string, piece: RegExp): [number, number, number][] {
  const once = (text: string) => {
    const at = new Map<string, number>();
    for (const m of text.matchAll(piece)) at.set(m[0], at.has(m[0]) ? -1 : m.index);
    return at;
  };
  const inB = once(b);
  type Link = { x: number; y: number; length: number; before?: Link };
  // The longest run in order: `ends[n]` is the one of n + 1 pieces that finishes earliest in `b`.
  const ends: Link[] = [];
  for (const [text, x] of once(a)) {
    const y = inB.get(text) ?? -1;
    if (x < 0 || y < 0) continue;
    let [low, high] = [0, ends.length];
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ends[mid]!.y < y) low = mid + 1;
      else high = mid;
    }
    ends[low] = { x, y, length: text.length, before: ends[low - 1] };
  }
  const out: [number, number, number][] = [];
  for (let link = ends.at(-1); link; link = link.before) out.push([link.x, link.y, link.length]);
  return out.reverse();
}

/** The steps that turn `a` into `b`, touching only what differs (a character diff, so edits around it survive). */
export function diffDelta(a: string, b: string): Delta {
  // Properties and body apart: a rewrite of both mustn't replace the line between them, which keeps typing out of the properties.
  const [x, y] = [frontmatterLength(a), frontmatterLength(b)];
  const steps = x && y ? [...diffText(a.slice(0, x), b.slice(0, y)), ...diffText(a.slice(x), b.slice(y))] : diffText(a, b);
  return steps.map(([op, text]) => (op === diff.EQUAL ? { retain: text.length } : op === diff.DELETE ? { delete: text.length } : { insert: text }));
}

/** `delta` moved `by` characters along (its leading retain grown or shrunk). */
function shiftDelta(delta: Delta, by: number): Delta {
  const lead = delta[0] && "retain" in delta[0] ? delta[0].retain : 0;
  const rest = lead ? delta.slice(1) : delta;
  return lead + by > 0 ? [{ retain: lead + by }, ...rest] : rest;
}
/** What `delta` put into `ranges` of the text it made, last first. */
function inserted(delta: Delta, ranges: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let at = 0;
  for (const step of delta) {
    if ("delete" in step) continue;
    const end = at + ("insert" in step ? step.insert.length : step.retain);
    if ("insert" in step) for (const [from, to] of ranges) if (from < end && to > at) out.push([Math.max(from, at), Math.min(to, end)]);
    at = end;
  }
  return out.reverse();
}
const peerRefused = (peer: Peer, error: string) => peer.send(JSON.stringify({ t: "refused", error }));
const firstChange = (delta: Delta) => (delta[0] && "retain" in delta[0] ? delta[0].retain : 0);
const isPeer = (origin: unknown): origin is Peer => typeof origin === "object" && origin !== null && "conn" in origin;

export class Room {
  readonly doc: Y.Doc;
  private text: Y.Text;
  private str: string;
  /** How much of the start of the text share links don't get, now and in the file as last written. */
  private hidden = 0;
  private savedHidden = 0;
  /** What's hidden, and as positions in the document, their last letter and the body's first (see measure). */
  private block = "";
  private blockEnd: Y.RelativePosition | null = null;
  private bodyStart: Y.RelativePosition | null = null;
  /** The body-only document for share links, made when the first one joins. */
  private body: Y.Doc | null = null;
  private bodyStr = "";
  /** The body document as of the last write. The next one made starts from it, so share clients can sync what they have. */
  private savedBody: Saved | null;
  /** The file as the room last wrote or read it, and the document's state at that moment. */
  private savedText: string;
  savedHash: string;
  private savedState: Uint8Array;
  /** Changes made here that the file doesn't have yet. */
  dirty = false;
  private saving: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveBy = 0;
  private failures = 0;
  /** An outside change turned up while a write was out: look at the file again once it's done. */
  private recheck = false;
  /** Changes not passed on yet, and the last one kept in the database (see publish). */
  private outgoing: { view: LiveView; update: Uint8Array; origin: unknown }[] = [];
  private logged = 0;
  /** A text the file may have by now though writing it failed, and the document it's from. */
  private tried: { text: string; state: Uint8Array } | null = null;
  /** The file's text was taken in but couldn't be kept: nothing is passed on until it is. */
  private unkept = false;
  /** Whose changes haven't been confirmed yet, one entry each, and whether cursors are to follow them. */
  private unconfirmed: Peer[] = [];
  private presenceDue = false;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private publishAfter = 0;
  /** Who changed the note since the last write, and who did before: someone new means the old text is kept as a version. */
  private editors = new Set<string>();
  private lastEditors = new Set<string>();
  private keepVersion = false;
  /** Whose change a bridged one from the body document is. */
  private editingAs: string | null = null;
  readonly peers = new Map<string, Peer>();
  private colorIndex = 0;
  /** Running from the start: whoever the room was opened for may never join. */
  private idleTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => void this.closeIfIdle(), IDLE_CLOSE_MS);
  closed = false;

  constructor(
    private hub: LiveHub,
    public path: string,
    note: Note,
    stored: Stored | null,
    log: Logged[] = [],
  ) {
    const content = normalize(note.content);
    this.doc = new Y.Doc(stored ? { guid: stored.guid } : {});
    this.text = textOf(this.doc);
    if (stored) Y.applyUpdate(this.doc, stored.state, FILE);
    this.savedBody = stored?.body ?? null;
    this.savedState = Y.encodeStateAsUpdate(this.doc);
    const had = (this.str = this.savedText = this.text.toString());
    this.setHidden((this.savedHidden = stored?.hidden ?? hiddenIn(had)));
    if (stored && log.length) {
      // The server went down before it wrote these. The file may be from just after one of them: written, but not noted.
      let known = had === content;
      for (const { state, body_state } of log) {
        if (state) Y.applyUpdate(this.doc, state, FILE);
        if (body_state && this.savedBody) this.savedBody = { ...this.savedBody, state: Y.mergeUpdates([this.savedBody.state, body_state]) };
        this.str = this.text.toString();
        this.setHidden(this.measure());
        if (known || this.str !== content) continue;
        known = true;
        this.savedHidden = this.hidden;
        this.savedText = content;
        this.savedState = Y.encodeStateAsUpdate(this.doc);
      }
      this.logged = log.at(-1)!.id;
      this.savedHash = known ? note.hash : stored.hash;
      this.dirty = this.str !== this.savedText;
      // Nobody can say whose they were.
      this.keepVersion = true;
    } else {
      // Changed since the room last saw it (or never opened before): the file's text, as an edit on what was there.
      if (had !== content) this.doc.transact(() => this.text.applyDelta(diffDelta(had, content)), FILE);
      this.str = this.savedText = content;
      this.setHidden((this.savedHidden = this.measure() || (this.hidden ? 0 : hiddenIn(content))));
      this.savedHash = note.hash;
      this.savedState = Y.encodeStateAsUpdate(this.doc);
      if (stored?.hash !== note.hash || had !== content) this.store();
    }
    this.text.observe((e, tr) => this.fullChanged(e.delta as Delta, tr.origin));
    this.doc.on("update", (update: Uint8Array, origin: unknown) => this.relay("full", update, origin));
    if (this.savedHash !== note.hash) this.absorb(note);
    else if (this.dirty) this.scheduleSave(SAVE_DELAY_MS);
    else if (log.length) this.storeAll();
  }

  /**
   * How much of the start of `doc` (the note, or a copy of it) isn't for share links. Its properties; but while an edit has
   * them broken (the closing `---` joined to the next line, or two people replacing them at once), everything up to where
   * they ended, until they're whole again or nothing's left of them.
   */
  private measure(doc = this.doc, str = this.str): number {
    const whole = frontmatterLength(str);
    const end = indexOf(this.blockEnd, doc);
    // Someone's new properties can land after words typed at the start of the body meanwhile, or after someone else's.
    const from = Math.max(whole, end);
    const added = this.block && blockWithin(str.slice(from, indexOf(this.bodyStart, doc)));
    if (added) return from + added;
    if (end === whole) return whole;
    // Closed by a line that was in the body: that's text, unless it was made into properties.
    if (end < whole) return end && !PROPERTY_LINES.test(str.slice(end, whole)) && keepsSome(str.slice(0, end), this.block) ? end : whole;
    const rest = str.slice(whole, end);
    return keepsSome(rest, this.block) || frontmatterLength(rest) ? end : whole;
  }

  /** The same for the file as last written, whose document isn't at hand. */
  private measureSaved(): number {
    const saved = new Y.Doc();
    Y.applyUpdate(saved, this.savedState);
    const hidden = this.measure(saved, this.savedText);
    saved.destroy();
    return hidden || hiddenIn(this.savedText);
  }

  private setHidden(hidden: number) {
    this.hidden = hidden;
    this.block = this.str.slice(0, hidden);
    this.blockEnd = hidden ? Y.createRelativePositionFromTypeIndex(this.text, hidden, -1) : null;
    if (!this.block || !this.bodyStart || indexOf(this.bodyStart, this.doc) < hidden) this.bodyStart = Y.createRelativePositionFromTypeIndex(this.text, hidden);
  }

  /** The body document as the note has it. */
  private syncBody() {
    const body = this.body;
    if (body && !this.closed) body.transact(() => textOf(body).applyDelta(diffDelta(this.bodyStr, this.str.slice(this.hidden))), BRIDGE);
  }

  private docOf(view: LiveView): Y.Doc {
    if (view === "full") return this.doc;
    if (this.body) return this.body;
    const body = (this.body = new Y.Doc(this.savedBody ? { guid: this.savedBody.guid } : {}));
    if (this.savedBody) Y.applyUpdate(body, this.savedBody.state, BRIDGE);
    this.bodyStr = this.str.slice(this.hidden);
    body.transact(() => textOf(body).applyDelta(diffDelta(textOf(body).toString(), this.bodyStr)), BRIDGE);
    this.savedBody = this.bodyNow();
    try {
      this.store();
      // What the note's document took in before there was a second one to keep it in step with.
      if (this.dirty) this.logged = this.hub.log(this.doc.guid, this.unsaved(), null);
    } catch (err) {
      this.body = null;
      console.warn(`[live] couldn't open a share link's document: ${(err as Error).message}`);
      throw new LiveError(503, "can't save right now, try again");
    }
    textOf(body).observe((e, tr) => this.bodyChanged(e.delta as Delta, tr.origin));
    body.on("update", (update: Uint8Array, origin: unknown) => this.relay("body", update, origin));
    return body;
  }

  /** What the document has that the file didn't when it was last written. */
  private unsaved() {
    return Y.encodeStateAsUpdate(this.doc, Y.encodeStateVectorFromUpdate(this.savedState));
  }

  private bodyNow(): Saved | null {
    return this.body ? { guid: this.body.guid, state: Y.encodeStateAsUpdate(this.body) } : this.savedBody;
  }

  /**
   * Keeps the documents that go with the file as last written, for the next room (see the constructor). They hold every
   * change logged up to `written`.
   */
  private store(written = 0) {
    this.hub.store(this.path, { guid: this.doc.guid, state: this.savedState, hash: this.savedHash, body: this.savedBody, hidden: this.savedHidden }, written);
  }

  /** Everything the room holds is in the file. */
  private storeAll() {
    this.publish();
    this.savedState = Y.encodeStateAsUpdate(this.doc);
    this.savedBody = this.bodyNow();
    this.savedHidden = this.hidden;
    this.store(this.logged);
  }

  join(init: PeerInit): Peer {
    if (this.closed) throw new LiveError(503, "the note closed, try again");
    // Visitors only: a busy share link mustn't keep the note's owner out of it.
    if (init.view === "body" && this.peers.size >= MAX_PEERS) throw new LiveError(503, "too many people in this note");
    // First, as it can fail: a peer nobody hears of would never leave.
    const doc = this.docOf(init.view);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const peer: Peer = { ...init, conn: random(), color: COLORS[this.colorIndex++ % COLORS.length]!, cursor: null, budget: { start: Date.now(), count: 0 } };
    this.peers.set(peer.conn, peer);
    // Who comes and goes, so "I can't see them" can be answered from the logs. Names only, never the text.
    console.log(`[live] ${peer.name} (${peer.view === "full" ? "signed in" : peer.editor ? "share link, editing" : "share link, reading"}) joined a note; ${this.peers.size} there`);
    peer.send(JSON.stringify({ t: "hello", guid: doc.guid, conn: peer.conn, hash: this.savedHash, dirty: this.dirty, color: peer.color, editor: peer.editor }));
    peer.send(frame(SYNC_STEP1, Y.encodeStateVector(doc)));
    this.sendPresence();
    return peer;
  }

  leave(conn: string) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    this.peers.delete(conn);
    console.log(`[live] ${peer.name} left a note; ${this.peers.size} there`);
    this.sendPresence();
    if (this.peers.size) return;
    void this.save();
    this.idleTimer = setTimeout(() => void this.closeIfIdle(), IDLE_CLOSE_MS);
  }

  private async closeIfIdle() {
    if (this.peers.size || this.closed) return;
    await this.save();
    if (this.peers.size) return;
    // Still can't write it (storage down): stay open, holding the text, and try again later.
    if (this.dirty) this.idleTimer = setTimeout(() => void this.closeIfIdle(), IDLE_CLOSE_MS);
    else this.close();
  }

  /** A message from a client: Yjs sync (binary) or a JSON control message. */
  receive(peer: Peer, data: string | Uint8Array) {
    if (!this.peers.has(peer.conn) || this.hub.stopping) return;
    const now = Date.now();
    if (now - peer.budget.start > 10_000) peer.budget = { start: now, count: 0 };
    if (++peer.budget.count > MAX_MESSAGES) return peer.close();
    if (typeof data === "string") return this.control(peer, data);
    const doc = this.docOf(peer.view);
    try {
      if (data[0] === SYNC_STEP1) {
        this.publish();
        // Couldn't be kept yet, so not to be handed out: the client comes back for it.
        if (this.unkept || this.outgoing.length) return peer.close();
        peer.send(frame(SYNC_STEP2, Y.encodeStateAsUpdate(doc, data.subarray(1))));
      } else if (data[0] === SYNC_STEP2 || data[0] === UPDATE) {
        // A reader's copy has nothing of its own to give; anything it sends is ignored.
        if (peer.editor) Y.applyUpdate(doc, data.subarray(1), peer);
        this.unconfirmed.push(peer);
        this.publishSoon();
      }
    } catch {
      peer.send(JSON.stringify({ t: "status", error: "couldn't read that change" }));
      peer.close();
    }
  }

  private control(peer: Peer, raw: string) {
    let msg: { t?: unknown; anchor?: unknown; head?: unknown };
    try {
      msg = raw.length < 4096 ? JSON.parse(raw) : {};
    } catch {
      return;
    }
    if (msg.t === "cursor") {
      peer.cursor = msg.anchor && msg.head && typeof msg.anchor === "object" && typeof msg.head === "object" ? { anchor: msg.anchor, head: msg.head } : null;
      this.sendPresence();
    } else if (msg.t === "save") {
      // "Save now" (before leaving the note, changing its properties, or reading its history).
      void this.save().then(() => peer.send(JSON.stringify({ t: "saved", hash: this.savedHash, dirty: this.dirty })));
    } else if (msg.t === "keep" && peer.editor) {
      // The next write keeps what it replaces as a version (restoring an old one).
      this.keepVersion = true;
    }
  }

  /** The note changed: tell the body document, and mark it to be written. */
  private fullChanged(delta: Delta, origin: unknown) {
    const before = this.str;
    this.str = this.text.toString();
    const hidden = this.hidden;
    // What a visitor types is body, even if it looks like properties.
    if (origin === BRIDGE && blockWithin(this.str.slice(hidden, indexOf(this.bodyStart, this.doc)))) this.bodyStart = null;
    this.setHidden(this.measure());
    if (origin === REVERT) return;
    if (isPeer(origin) && this.str.length > MAX_NOTE_BYTES) return this.refuse(origin, this.doc, this.str, before, "note too large");
    if (this.body && origin !== BRIDGE) {
      // Only the body changed: the same steps, moved past the frontmatter. Otherwise the body's difference.
      const bodyDelta =
        hidden === this.hidden && firstChange(delta) >= hidden ? shiftDelta(delta, -hidden) : diffDelta(before.slice(hidden), this.str.slice(this.hidden));
      const body = this.body;
      body.transact(() => textOf(body).applyDelta(bodyDelta), BRIDGE);
    }
    const who = origin === BRIDGE ? this.editingAs : isPeer(origin) ? origin.principal : null;
    if (!who) return;
    this.editors.add(who);
    if (!this.dirty) {
      this.dirty = true;
      for (const peer of this.peers.values()) peer.send(JSON.stringify({ t: "dirty" }));
    }
    this.scheduleSave(SAVE_DELAY_MS);
  }

  /** A share client changed the body: checked, then made in the note. */
  private bodyChanged(delta: Delta, origin: unknown) {
    const before = this.bodyStr;
    this.bodyStr = textOf(this.body!).toString();
    if (!isPeer(origin)) return;
    const fm = this.hidden;
    // A closing `---` with no newline after it would join the visitor's first line onto it.
    const gap = fm && frontmatterLength(this.str) === fm && this.bodyStr && this.str[fm - 1] !== "\n" ? "\n" : "";
    const full = this.str.slice(0, fm) + gap + this.bodyStr;
    const refused = full.length > MAX_NOTE_BYTES ? "note too large" : (origin.allow?.(this.str, full, fm) ?? null);
    // A visitor back from offline sends all they typed as one change: only what they added to the refused parts goes.
    let cut: [number, number][] = [];
    if (refused) {
      const start = fm + gap.length;
      cut = inserted(shiftDelta(delta, start), origin.notAllowed?.(this.str, full) ?? []);
      let left = full;
      for (const [from, to] of cut) left = left.slice(0, from) + left.slice(to);
      const nothingElse = left.replace(/\s/g, "") === this.str.replace(/\s/g, "");
      if (!cut.length || nothingElse || left.length > MAX_NOTE_BYTES || origin.allow?.(this.str, left, fm)) return this.refuse(origin, this.body!, this.bodyStr, before, refused);
      peerRefused(origin, refused);
      const body = this.body!;
      queueMicrotask(() => body.transact(() => cut.forEach(([from, to]) => textOf(body).delete(from - start, to - from)), REVERT));
    }
    this.editingAs = origin.principal;
    this.doc.transact(() => {
      if (gap) this.text.insert(fm, gap);
      this.text.applyDelta(shiftDelta(delta, fm + gap.length));
      for (const [from, to] of cut) this.text.delete(from, to - from);
    }, BRIDGE);
    this.editingAs = null;
    // It made the properties whole: what closes them is no longer part of the body.
    if (this.bodyStr !== this.str.slice(this.hidden)) queueMicrotask(() => this.syncBody());
    origin.onEdit?.();
  }

  /** Undoes a change that isn't allowed, for everyone (as soon as the change that made it has finished). */
  private refuse(peer: Peer, doc: Y.Doc, now: string, before: string, error: string) {
    peerRefused(peer, error);
    const undo = diffDelta(now, before);
    queueMicrotask(() => doc.transact(() => textOf(doc).applyDelta(undo), REVERT));
  }

  /** A change to one view's document, to everyone else on it, once what it changed in the other is in too. */
  private relay(view: LiveView, update: Uint8Array, origin: unknown) {
    if (this.outgoing.push({ view, update, origin }) === 1) queueMicrotask(() => this.publishSoon());
  }

  /** Publishes now, or in a moment if a change was only just put on disk: typing comes faster than that should be done. */
  private publishSoon() {
    const wait = this.body && this.outgoing.length ? this.publishAfter - performance.now() : 0;
    if (wait <= 0) this.publish();
    else this.publishTimer ??= setTimeout(() => this.publish(), wait);
  }

  /** Passes on the changes made, kept in the database first if there are two documents to come back in step. */
  private publish() {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    const out = this.outgoing;
    if (this.unkept || (this.body && out.length)) {
      const started = performance.now();
      const of = (view: LiveView) => {
        const updates = out.filter((u) => u.view === view).map((u) => u.update);
        return updates.length ? Y.mergeUpdates(updates) : null;
      };
      try {
        if (this.unkept) this.store();
        this.unkept = false;
        if (this.body && out.length) this.logged = this.hub.log(this.doc.guid, of("full"), of("body"));
      } catch (err) {
        // Not passed on or confirmed until it's kept: whoever made it still has it to send again.
        console.warn(`[live] couldn't keep a change, retrying: ${(err as Error).message}`);
        this.publishAfter = performance.now() + LOG_RETRY_MS;
        this.publishTimer = setTimeout(() => this.publish(), LOG_RETRY_MS);
        for (const peer of this.peers.values()) peer.send(CANT_SAVE);
        return;
      }
      // A slow disk gets longer: the server does nothing else while it waits for it.
      const now = performance.now();
      this.publishAfter = now + Math.max(LOG_EVERY_MS, 5 * (now - started));
    }
    this.outgoing = [];
    for (const { view, update, origin } of out) {
      const msg = frame(UPDATE, update);
      for (const peer of this.peers.values()) if (peer.view === view && peer !== origin) peer.send(msg);
    }
    for (const peer of this.unconfirmed.splice(0)) peer.send(ACK);
    if (this.presenceDue) this.sendPresence();
  }

  /** Someone's cursor as a position in `view`'s document. */
  private cursorFor(p: Peer, view: LiveView): Cursor | null {
    if (!p.cursor || p.view === view) return p.cursor;
    const from = this.docOf(p.view);
    const to = textOf(this.docOf(view));
    const fm = this.hidden;
    const convert = (rel: unknown) => {
      try {
        const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(rel), from);
        if (!abs) return null;
        const index = p.view === "full" ? abs.index - fm : abs.index + fm;
        return index < 0 ? null : Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(to, index));
      } catch {
        return null;
      }
    };
    const anchor = convert(p.cursor.anchor);
    const head = convert(p.cursor.head);
    return anchor && head ? { anchor, head } : null;
  }

  /** Who is here and where their cursors are, to everyone (each in their own view). */
  sendPresence() {
    // A cursor can be in text the others haven't been sent yet.
    this.presenceDue = this.unkept || this.outgoing.length > 0;
    if (this.presenceDue) return;
    for (const peer of this.peers.values()) {
      const people = [...this.peers.values()]
        .filter((p) => p.editor || p.view === "full")
        .map((p) => ({ id: p.conn, name: p.name, color: p.color, cursor: this.cursorFor(p, peer.view), me: p === peer }));
      peer.send(JSON.stringify({ t: "presence", people }));
    }
  }

  private scheduleSave(ms: number) {
    const now = Date.now();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    else this.saveBy = now + Math.max(ms, MAX_SAVE_WAIT_MS);
    this.saveTimer = setTimeout(() => void this.save(), Math.max(0, Math.min(ms, this.saveBy - now)));
  }

  /** Writes the file now if it's behind. Resolves once it's written (or couldn't be). */
  async save(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.saving) {
      await this.saving;
      if (this.dirty && !this.closed) return this.save();
      return;
    }
    if (!this.dirty || this.closed) return;
    this.saving = this.write().finally(() => (this.saving = null));
    await this.saving;
    if (this.recheck) {
      this.recheck = false;
      await this.checkFile();
    }
  }

  async saveFallback(path: string, content: string, baseHash: string, guid: string, update: Uint8Array, keepVersion?: boolean): Promise<NoteMeta> {
    while (this.saving) await this.saving;
    if (this.closed || path !== this.path) {
      // Closed (or renamed) while this waited: with the current note, as any other conflict, or it reads as deleted.
      const current = await this.hub.vault.read(path).catch((err: unknown) => {
        if (err instanceof VaultError && err.status === 404) throw new VaultError(409, "note was deleted");
        throw err;
      });
      if (current.hash === baseHash) return (await this.hub.open(path)).saveFallback(path, content, baseHash, guid, update, keepVersion);
      throw new VaultError(409, "note changed since it was read", current);
    }
    const write = this.writeFallback(path, content, baseHash, guid, update, keepVersion);
    this.saving = write.then(() => {}, () => {});
    try {
      return await write;
    } finally {
      this.saving = null;
      if (!this.peers.size && !this.idleTimer && !this.closed) {
        this.idleTimer = setTimeout(() => void this.closeIfIdle(), IDLE_CLOSE_MS);
      }
      if (this.recheck) {
        this.recheck = false;
        await this.checkFile();
      }
    }
  }

  private async writeFallback(path: string, content: string, baseHash: string, guid: string, update: Uint8Array, keepVersion?: boolean) {
    if (baseHash !== this.savedHash) {
      const current = await this.hub.vault.read(path).catch((err: unknown) => {
        if (err instanceof VaultError && err.status === 404) throw new VaultError(409, "note was deleted");
        throw err;
      });
      if (current.hash !== baseHash) throw new VaultError(409, "note changed since it was read", current);
      this.absorb(current);
    }
    if (guid !== this.doc.guid) {
      return this.hub.vault.write(path, content, baseHash, { keepVersion });
    }
    // Take the queued changes with their original Yjs identities, not as a second diff of the same text.
    // Fork the saved revision so concurrent live changes absent from the queued snapshot are not overwritten.
    const fork = new Y.Doc();
    let state: Uint8Array;
    try {
      Y.applyUpdate(fork, this.savedState);
      try {
        Y.applyUpdate(fork, update);
      } catch {
        throw new VaultError(400, "invalid live update");
      }
      const theirs = normalize(content);
      const queued = textOf(fork).toString();
      if (queued !== theirs) textOf(fork).applyDelta(diffDelta(queued, theirs));
      state = Y.encodeStateAsUpdate(fork);
    } finally {
      fork.destroy();
    }
    const saved = await this.writeFile(path, content, state, baseHash, keepVersion);
    this.savedText = normalize(content);
    this.savedHash = saved.hash;
    this.savedState = state;
    Y.applyUpdate(this.doc, state, FILE);
    this.savedHidden = this.measureSaved();
    this.dirty = this.str !== this.savedText;
    this.settle();
    return saved;
  }

  private async write(): Promise<void> {
    this.publish();
    // Kept before the file has it, or a crash in between makes the file's text an edit from elsewhere: there twice.
    if (this.unkept || this.outgoing.length) return this.retry();
    if (!this.body && this.str !== this.savedText) {
      try {
        this.logged = this.hub.log(this.doc.guid, this.unsaved(), null);
      } catch (err) {
        return this.retry(err);
      }
    }
    const written = this.logged;
    const path = this.path;
    const text = this.str;
    const state = Y.encodeStateAsUpdate(this.doc);
    const body = this.bodyNow();
    const hidden = this.hidden;
    // Someone new editing (a share link's visitor, or a second person after the first) keeps what was there as a
    // version, so the owner can undo it. One person typing on their own gets the usual one version per sitting.
    const fresh = [...this.editors].some((e) => !this.lastEditors.has(e) && (this.lastEditors.size > 0 || e.startsWith("share:")));
    try {
      if (text !== this.savedText) {
        const saved = await this.writeFile(path, text, state, this.savedHash, this.keepVersion || fresh);
        this.savedText = text;
        this.savedHash = saved.hash;
        if (this.editors.size) this.lastEditors = this.editors;
        this.editors = new Set();
        this.keepVersion = false;
      }
      this.savedState = state;
      this.savedBody = body;
      this.savedHidden = hidden;
      this.store(written);
      this.dirty = this.str !== text;
      this.failures = 0;
      this.sendSaved();
    } catch (err) {
      const status = err instanceof VaultError ? err.status : 503;
      if (err instanceof VaultError && status === 409 && err.current && "content" in err.current) {
        // Changed elsewhere since the room last wrote it: take that in, then write again on top of it. As part of this
        // save: whoever waits for it (shutting down, "save now") needs the text in the file.
        this.absorb(err.current);
        return this.write();
      } else if (this.path !== path) this.scheduleSave(0);
      else if (status === 404 || status === 409) this.gone();
      else this.retry(err);
    }
  }

  /**
   * Writes the file, remembering the text if it may be there though the write failed (it couldn't be indexed, say). The
   * next write finds out first, so there's never more than one to remember.
   */
  private async writeFile(path: string, content: string, state: Uint8Array, baseHash: string, keepVersion?: boolean) {
    if (this.tried) {
      const current = await this.hub.vault.read(path).catch((err: unknown) => {
        if (err instanceof VaultError && err.status === 404) return null; // for the write to say
        throw err;
      });
      if (current && current.hash !== baseHash) throw new VaultError(409, "note changed since it was read", current);
      this.tried = null;
    }
    try {
      return await this.hub.vault.write(path, content, baseHash, { keepVersion });
    } catch (err) {
      if (!(err instanceof VaultError) || err.status >= 500) this.tried = { text: normalize(content), state };
      throw err;
    }
  }

  /** Something couldn't be saved or kept: again in a while. */
  private retry(err?: unknown) {
    if (this.closed) return;
    if (err && !(err instanceof VaultError)) console.warn(`[live] couldn't save: ${(err as Error).message}`);
    this.failures++;
    const told = err instanceof VaultError && err.status === 400 ? JSON.stringify({ t: "status", error: err.message }) : CANT_SAVE;
    for (const peer of this.peers.values()) peer.send(told);
    this.scheduleSave(Math.min(30_000, 2000 * 2 ** Math.min(this.failures, 4)));
  }

  /** Keeps the documents that go with the file as it's now known to be. */
  private settle() {
    try {
      if (this.dirty) this.store();
      else this.storeAll();
      this.unkept = false;
    } catch (err) {
      this.unkept = this.dirty = true;
      return this.retry(err);
    }
    if (this.dirty) this.scheduleSave(SAVE_DELAY_MS);
    this.sendSaved();
  }

  private sendSaved() {
    this.publish();
    const msg = JSON.stringify({ t: "saved", hash: this.savedHash, dirty: this.dirty });
    for (const peer of this.peers.values()) peer.send(msg);
  }

  /**
   * The file as it is now, merged in. What changed since the room's last write is made as an edit on a copy of the
   * document as it was then, and that edit merged into the room: Yjs puts it among everything typed since.
   */
  private absorb(current: { content: string; hash: string }) {
    const theirs = normalize(current.content);
    let base = { text: this.savedText, state: this.savedState };
    if (this.tried) {
      // A write of ours may have got there after all, and been edited since: the one closest to what's there now.
      const changed = (from: string) => diffDelta(from, theirs).reduce((n, step) => n + ("insert" in step ? step.insert.length : "delete" in step ? step.delete : 0), 0);
      if (changed(this.tried.text) < changed(base.text)) base = this.tried;
    }
    if (theirs !== this.savedText) {
      const fork = new Y.Doc({ guid: this.doc.guid });
      Y.applyUpdate(fork, base.state);
      fork.transact(() => textOf(fork).applyDelta(diffDelta(base.text, theirs)));
      this.savedState = Y.encodeStateAsUpdate(fork);
      fork.destroy();
      Y.applyUpdate(this.doc, this.savedState, FILE);
      // Lines added at the end (a todo, a daily note's entry) can land right after words typed there meanwhile.
      const added = /(^|\n)$/.test(base.text) && theirs.startsWith(base.text) ? theirs.slice(base.text.length) : "";
      const at = this.str.length - added.length;
      if (added && at && this.str.endsWith(added) && this.str[at - 1] !== "\n") this.doc.transact(() => textOf(this.doc).insert(at, "\n"), FILE);
    }
    this.tried = null;
    this.savedText = theirs;
    this.savedHash = current.hash;
    this.savedHidden = this.measureSaved();
    this.dirty = this.str !== theirs;
    this.settle();
  }

  /** After an outside change to the file (a scan, another device, an assistant): merge it in if it's new. */
  async checkFile() {
    if (this.closed) return;
    if (this.saving) {
      this.recheck = true;
      return;
    }
    const before = this.savedHash;
    let note: Note;
    try {
      note = await this.hub.vault.read(this.path);
    } catch {
      // Not there: deleted or halfway through a rename. Either has its own event (see onEvent), so it's not called gone here.
      return;
    }
    // A write of ours started or landed meanwhile: what was read may be older than it.
    if (this.saving || this.savedHash !== before) {
      this.recheck = true;
      if (!this.saving) void this.save().then(() => this.checkFile());
      return;
    }
    if (note.hash !== this.savedHash) this.absorb(note);
  }

  moved(to: string) {
    this.path = to;
    for (const peer of this.peers.values()) if (peer.view === "full") peer.send(JSON.stringify({ t: "moved", path: to }));
  }

  /** Deleted (or moved away, or no longer shared): everyone's told, and the room closes. */
  gone() {
    for (const peer of this.peers.values()) {
      peer.send(JSON.stringify({ t: "gone" }));
      peer.close();
    }
    this.close();
  }

  /** A share link's editing was turned off, or the link stopped. */
  shareChanged(shareId: string, editable: boolean | null) {
    for (const peer of [...this.peers.values()]) {
      if (peer.shareId !== shareId) continue;
      if (editable === null) {
        peer.send(JSON.stringify({ t: "gone" }));
        peer.close();
        this.leave(peer.conn);
      } else if (!editable && peer.editor) {
        peer.editor = false;
        peer.send(JSON.stringify({ t: "readonly" }));
        this.sendPresence();
      }
    }
  }

  private close() {
    if (this.closed) return;
    this.closed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.peers.clear();
    this.hub.forget(this);
    this.doc.destroy();
    this.body?.destroy();
  }
}

/** The open rooms of one vault, and the stored state of every note that has been open. */
export class LiveHub {
  private rooms = new Map<string, Room>();
  private opening = new Map<string, Promise<Room>>();
  stopping = false;

  constructor(readonly vault: Vault) {
    vault.events.on("event", (e: VaultEvent) => this.onEvent(e));
    vault.beforeTrash = async (path) => {
      await Promise.all([...this.rooms.values()].filter((r) => r.path === path || r.path.startsWith(path + "/")).map((r) => r.save()));
    };
    vault.db.exec("DELETE FROM live_updates WHERE guid NOT IN (SELECT guid FROM live_docs)");
    // Typing the server went down with: into the files now, not whenever someone opens those notes again.
    for (const { path } of vault.db.query<{ path: string }, []>("SELECT path FROM live_docs WHERE guid IN (SELECT guid FROM live_updates)").all())
      this.open(path).catch(() => {}); // in the trash, say: it waits there with the note
  }

  private onEvent(e: VaultEvent) {
    if (e.type === "note.moved") {
      this.vault.db.query("DELETE FROM live_docs WHERE path = ?").run(e.path);
      this.vault.db.query("UPDATE live_docs SET path = ? WHERE path = ?").run(e.path, e.from);
      const room = this.rooms.get(e.from);
      if (!room) return;
      this.rooms.delete(e.from);
      this.rooms.get(e.path)?.gone();
      this.rooms.set(e.path, room);
      room.moved(e.path);
      void assistantWrites.exit(() => room.checkFile());
      return;
    }
    if (e.type === "note.deleted") this.vault.db.query("DELETE FROM live_docs WHERE path = ?").run(e.path);
    const room = this.rooms.get(e.path);
    if (!room) return;
    if (e.type === "note.deleted") room.gone();
    else if (e.type === "note.updated" || e.type === "note.created") void assistantWrites.exit(() => room.checkFile());
  }

  store(path: string, { guid, state, hash, body, hidden }: Stored, written: number) {
    const { db } = this.vault;
    db.transaction(() => {
      db.query("INSERT OR REPLACE INTO live_docs (path, guid, state, hash, body_guid, body_state, updated_at, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(path, guid, state, hash, body?.guid ?? null, body?.state ?? null, Date.now(), hidden);
      if (written) db.query("DELETE FROM live_updates WHERE guid = ? AND id <= ?").run(guid, written);
    })();
  }

  /** Keeps a change until the file has it. */
  log(guid: string, state: Uint8Array | null, body: Uint8Array | null): number {
    return Number(this.vault.db.query("INSERT INTO live_updates (guid, state, body_state) VALUES (?, ?, ?)").run(guid, state, body).lastInsertRowid);
  }

  private unwritten(guid: string): Logged[] {
    return this.vault.db.query<Logged, [string]>("SELECT id, state, body_state FROM live_updates WHERE guid = ? ORDER BY id").all(guid);
  }

  private stored(path: string): Stored | null {
    const row = this.vault.db
      .query<Saved & { hash: string; hidden: number | null; body_guid: string | null; body_state: Uint8Array | null }, [string]>(
        "SELECT guid, state, hash, hidden, body_guid, body_state FROM live_docs WHERE path = ?",
      )
      .get(path);
    return row && { ...row, body: row.body_guid && row.body_state ? { guid: row.body_guid, state: row.body_state } : null };
  }

  async open(path: string): Promise<Room> {
    path = cleanPath(path, "note");
    if (isBoard(path)) throw new LiveError(400, "boards aren't edited live");
    const open = this.rooms.get(path);
    if (open) return open;
    let opening = this.opening.get(path);
    if (!opening) {
      opening = this.vault
        .read(path)
        .then((note) => {
          const stored = this.stored(path);
          const room = this.rooms.get(path) ?? new Room(this, path, note, stored, stored ? this.unwritten(stored.guid) : []);
          this.rooms.set(path, room);
          return room;
        })
        .finally(() => this.opening.delete(path));
      this.opening.set(path, opening);
    }
    return opening;
  }

  /** Where the note at `path` is now: there, or where it was just moved to (or is being moved to right now). */
  async locate(path: string): Promise<string> {
    path = cleanPath(path, "note");
    await this.vault.settled(path);
    try {
      return (await this.vault.read(path)).path;
    } catch (err) {
      const to = err instanceof VaultError && err.status === 404 && (await this.vault.movedTo(path));
      if (!to) throw err;
      return to;
    }
  }

  /**
   * How much of the start of a note its share link leaves out: its properties, and what's left of them if an edit broke
   * their block. The last room to have the note knows where they ended, or can work it out if the file changed since.
   */
  async hidden(path: string, note: { content: string; hash: string }): Promise<number> {
    let row = this.stored(path);
    if (row && row.hash !== note.hash && !frontmatterLength(note.content)) {
      const room = await this.open(path).catch(() => null);
      await room?.checkFile();
      row = this.stored(path);
    }
    if (row?.hidden == null || row.hash !== note.hash) return hiddenIn(note.content);
    // The room counts its own line ends, \n; the file may have \r\n.
    let at = 0;
    for (let n = row.hidden; n > 0; n--) at += note.content.startsWith("\r\n", at) ? 2 : 1;
    return at;
  }

  room(path: string) {
    return this.rooms.get(path);
  }

  forget(room: Room) {
    if (this.rooms.get(room.path) === room) this.rooms.delete(room.path);
  }

  /** Writes every room that's behind (tests). */
  async flush() {
    await Promise.all([...this.rooms.values()].map((r) => r.save()));
  }

  /**
   * Shutting down: writes what's here and takes in nothing more. An edit passed on but never written would come back
   * from both the note's document and its share link's, doubled; one that's ignored syncs once, after the restart.
   */
  stop() {
    this.stopping = true;
    return this.flush();
  }
}

const hubs = new WeakMap<Vault, LiveHub>();
export function liveFor(vault: Vault): LiveHub {
  let hub = hubs.get(vault);
  if (!hub) hubs.set(vault, (hub = new LiveHub(vault)));
  return hub;
}

// ---- WebSockets: Bun.serve's `websocket` handlers hand each socket to the room it was opened for

type SocketData = { open(ws: ServerWebSocket<SocketData>): void; message(ws: ServerWebSocket<SocketData>, data: string | Uint8Array): void; close(): void };
export const liveSocket = {
  open: (ws: ServerWebSocket<SocketData>) => ws.data.open(ws),
  message: (ws: ServerWebSocket<SocketData>, data: string | Buffer) => ws.data.message(ws, data),
  close: (ws: ServerWebSocket<SocketData>) => ws.data.close(),
};

/**
 * Upgrades the request to a live socket in `room`. A plain GET (no upgrade) gets 426: the client asks that way after a
 * socket fails, to tell "live editing is here, the connection dropped" from a refusal.
 */
export function liveSocketResponse(c: Context, room: Room, init: Omit<PeerInit, "send" | "close">, active: () => boolean = () => true, asked = room.path) {
  const server = c.env as Server<SocketData> | undefined;
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket" || typeof server?.upgrade !== "function")
    return c.json({ error: "live editing needs a WebSocket" }, 426);
  let peer: Peer | null = null;
  const data: SocketData = {
    open(ws) {
      try {
        peer = room.join({ ...init, send: (d) => void (active() ? ws.send(d) : ws.close()), close: () => ws.close() });
        // Renamed while the client was away.
        if (init.view === "full" && room.path !== asked) peer.send(JSON.stringify({ t: "moved", path: room.path }));
      } catch (err) {
        if (!(err instanceof LiveError)) throw err;
        ws.send(JSON.stringify({ t: "refused", error: err.message, status: err.status }));
        ws.close();
      }
    },
    message: (ws, d) => (active() ? peer && room.receive(peer, d) : ws.close()),
    close() {
      if (peer) room.leave(peer.conn);
      peer = null;
    },
  };
  return server.upgrade(c.req.raw, { data }) ? new Response(null) : c.json({ error: "couldn't upgrade" }, 400);
}

/** Signed in: `/api/live?path=…`. Full-scope tokens only (see app.ts). */
export async function signedInSocket(c: Context, vault: Vault, subject: string, name: string, publicUrls: string[], active: () => boolean) {
  // An open note reconnecting after another tab signed in as someone else mustn't join a note of theirs.
  const expected = c.req.query("subject");
  if (expected !== undefined && expected !== subject) return c.json({ error: "The signed-in account changed" }, 412);
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    // A browser can't see why its socket was refused, so a note deleted meanwhile has to answer 404 here.
    const err = await liveFor(vault).locate(c.req.query("path") ?? "").then(() => null, (err) => err);
    if (err && !(err instanceof VaultError)) throw err;
    return err ? c.json({ error: err.message }, err.status) : c.json({ error: "live editing needs a WebSocket" }, 426);
  }
  // The browser sends the session cookie with a socket from any page, so it must come from Sink's own.
  const origin = c.req.header("origin");
  if (!c.req.header("authorization") && !(origin && publicUrls.includes(origin))) return c.json({ error: "cross-origin request refused" }, 403);
  let room: Room;
  let asked: string;
  try {
    asked = cleanPath(c.req.query("path") ?? "", "note");
    const hub = liveFor(vault);
    room = await hub.open(asked).catch(async (err) => {
      if (err instanceof VaultError && err.status === 404) return hub.open(await hub.locate(asked));
      throw err;
    });
  } catch (err) {
    if (err instanceof LiveError || err instanceof VaultError) return c.json({ error: err.message }, err.status);
    throw err;
  }
  return liveSocketResponse(c, room, { principal: `owner:${subject}`, name, view: "full", editor: true }, active, asked);
}
