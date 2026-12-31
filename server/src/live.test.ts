import { describe, expect, test, beforeEach, afterEach, setSystemTime } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { openDb } from "./db";
import { Auth } from "./auth";
import { Oidc } from "./oidc";
import { createApp } from "./app";
import { Users } from "./users";
import { Vault, VaultError } from "./notes";
import { diffDelta, liveFor, LiveHub, liveSocket, SYNC_STEP1, SYNC_STEP2, UPDATE } from "./live";

const PUBLIC = "https://sink.test";

function makeSetup() {
  const db = openDb(":memory:");
  const vaultDir = mkdtempSync(join(tmpdir(), "sink-live-"));
  const vault = new Vault(db, vaultDir);
  const auth = new Auth(db);
  const oidc = new Oidc({ issuer: "https://auth.test/", clientId: "c", clientSecret: "s", allowedUsers: [], allowedGroups: [], allowAnyone: true, name: "Test" });
  const users = new Users(db, { db, vault }, { dir: mkdtempSync(join(tmpdir(), "sink-live-users-")) });
  users.seen({ sub: "abc123", username: "sam" });
  const app = createApp({ db, vault, users, auth, oidc, config: { secureCookies: false, maxUploadBytes: 5 * 1024 * 1024, webDir: undefined, publicUrls: [PUBLIC] } });
  const token = auth.issueToken("test", "abc123");
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: liveSocket });
  return { db, vault, vaultDir, app, auth, token, server, ws: `ws://localhost:${server.port}` };
}

let s: ReturnType<typeof makeSetup>;
const clients: Client[] = [];
beforeEach(() => {
  s = makeSetup();
});
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  s.server.stop(true);
});

const frame = (type: number, payload: Uint8Array) => new Uint8Array([type, ...payload]);
const until = async (ok: () => boolean, what: string, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
};

/** A live client as the web app runs one: its own Yjs copy, synced over the socket. */
class Client {
  ws!: WebSocket;
  messages: any[] = [];
  acks = 0;
  synced = false;
  closed = false;
  constructor(public doc = new Y.Doc()) {
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote" && this.ws?.readyState === WebSocket.OPEN) this.ws.send(frame(UPDATE, update));
    });
  }
  connect(url: string, headers: Record<string, string> = {}) {
    this.synced = false;
    this.closed = false;
    this.ws = new WebSocket(url, { headers } as any);
    this.ws.binaryType = "arraybuffer";
    this.ws.onclose = () => (this.closed = true);
    this.ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        const msg = JSON.parse(e.data);
        if (msg.t === "ack") this.acks++;
        else this.messages.push(msg);
        if (msg.t === "hello") {
          // Someone else's document (a fresh client, or after the server lost track of it): start from the server's.
          if (msg.guid !== this.doc.guid) {
            const old = this.doc;
            this.doc = new Y.Doc({ guid: msg.guid });
            this.doc.on("update", (update: Uint8Array, origin: unknown) => {
              if (origin !== "remote" && this.ws.readyState === WebSocket.OPEN) this.ws.send(frame(UPDATE, update));
            });
            old.destroy();
          }
          this.ws.send(frame(SYNC_STEP1, Y.encodeStateVector(this.doc)));
        }
        return;
      }
      const data = new Uint8Array(e.data);
      if (data[0] === SYNC_STEP1) this.ws.send(frame(SYNC_STEP2, Y.encodeStateAsUpdate(this.doc, data.subarray(1))));
      else {
        Y.applyUpdate(this.doc, data.subarray(1), "remote");
        if (data[0] === SYNC_STEP2) this.synced = true;
      }
    };
    return this;
  }
  get text() {
    return this.doc.getText("t").toString();
  }
  insert(at: number, text: string) {
    this.doc.getText("t").insert(at, text);
  }
  delete(at: number, length: number) {
    this.doc.getText("t").delete(at, length);
  }
  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }
  cursor(at: number) {
    const rel = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(this.doc.getText("t"), at));
    this.send({ t: "cursor", anchor: rel, head: rel });
  }
  /** The next message of type `t` not taken yet. */
  async next(t: string, ms = 2000) {
    await until(() => this.messages.some((m) => m.t === t), `${t}; got ${this.messages.map((m) => m.t).join(", ")}`, ms);
    return this.messages.splice(
      this.messages.findIndex((m) => m.t === t),
      1,
    )[0];
  }
  close() {
    this.ws?.close();
  }
}

async function put(path: string, content: string) {
  const res = await s.app.request("/api/notes", {
    method: "POST",
    headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
    body: JSON.stringify({ title: path.replace(/\.md$/, ""), content }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { path: string; hash: string };
}

async function open(path: string, doc?: Y.Doc) {
  const c = new Client(doc).connect(`${s.ws}/api/live?path=${encodeURIComponent(path)}`, { authorization: `Bearer ${s.token}` });
  clients.push(c);
  await until(() => c.synced, "sync");
  return c;
}

async function openShare(id: string, name = "") {
  const c = new Client().connect(`${s.ws}/api/public/share/${id}/live?name=${encodeURIComponent(name)}`);
  clients.push(c);
  await until(() => c.synced, "sync");
  return c;
}

const post = (path: string, body: unknown) =>
  s.app.request(path, { method: "POST", headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

/** "Save now", as the editor asks before leaving a note. */
/**
 * Saves now, and waits for the file to have everything. Taking in an outside change says "saved" too, still dirty,
 * before the write that puts it all in the file.
 */
async function save(c: Client) {
  await Bun.sleep(20);
  c.messages = c.messages.filter((m) => m.t !== "saved");
  c.send({ t: "save" });
  for (;;) {
    const saved = await c.next("saved");
    if (!saved.dirty) return saved;
  }
}

const file = (path: string) => readFileSync(join(s.vaultDir, path), "utf8");

const write = (path: string, content: string, baseHash: string, doc?: Y.Doc) =>
  s.app.request(`/api/notes/file?path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      content,
      base_hash: baseHash,
      live: doc && { guid: doc.guid, update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64") },
    }),
  });

describe("live editing", () => {
  test("typing not written yet goes to the trash with its note, and back", async () => {
    const note = await put("Bin.md", "hello\n");
    const c = await open("Bin.md");
    const room = () => (liveFor(s.vault).room("Bin.md") as any).str as string;
    c.insert(5, " world");
    await until(() => room().includes("world"), "typing");
    const del = (q: string) => s.app.request(`/api/notes/file?path=Bin.md${q}`, { method: "DELETE", headers: { authorization: `Bearer ${s.token}` } });
    expect((await del(`&base_hash=${note.hash}`)).status).toBe(409);
    c.insert(0, "oh ");
    await until(() => room().startsWith("oh"), "typing");
    const { trashed_to } = (await (await del("")).json()) as { trashed_to: string };
    expect(file(trashed_to)).toBe("oh hello world\n");
  });

  test("an old path that had another note since doesn't lead to the one moved from it", async () => {
    await put("Was.md", "first\n");
    await open("Was.md");
    await post("/api/notes/move", { from: "Was.md", to: "Now.md" });
    expect(await liveFor(s.vault).locate("Was.md")).toBe("Now.md");
    await put("Was.md", "second\n");
    await s.vault.trash("Was.md");
    expect(liveFor(s.vault).locate("Was.md")).rejects.toThrow();
  });

  test("a revoked sign-in's open socket can't go on editing", async () => {
    await put("Revoked.md", "hello\n");
    const phone = s.auth.issueToken("Lost phone", "abc123");
    const c = new Client().connect(`${s.ws}/api/live?path=Revoked.md`, { authorization: `Bearer ${phone}` });
    clients.push(c);
    await until(() => c.synced, "sync");
    await s.app.request(`/api/auth/tokens/${s.auth.check(phone)!.id}`, { method: "DELETE", headers: { authorization: `Bearer ${s.token}` } });
    expect(s.auth.check(phone)).toBeNull();
    c.insert(0, "after revoke ");
    await Bun.sleep(1500);
    expect(file("Revoked.md")).toBe("hello\n");
  });

  for (const [property, theirs] of [["publish", "hello\nfrom assistant\n"], ["private", "---\nprivate: true\n---\nhello\n"]] as const) {
    test(`an assistant's save doesn't put its limits on the owner's live typing (${property})`, async () => {
      const note = await put("Both.md", "hello\n");
      const c = await open("Both.md");
      const typed = property === "publish" ? "---\npublish: true\n---\n" : " typed";
      c.insert(property === "publish" ? 0 : 5, typed);
      await until(() => c.acks > 0, "ack");
      const res = await s.app.request("/api/notes/file?path=Both.md", {
        method: "PUT",
        headers: { authorization: `Bearer ${s.auth.issueToken("assistant", "abc123", "mcp")}`, "content-type": "application/json" },
        body: JSON.stringify({ content: theirs, base_hash: note.hash }),
      });
      expect(res.status).toBe(200);
      await Bun.sleep(2500);
      expect(file("Both.md")).toContain(typed);
      expect(c.closed).toBe(false);
    });
  }

  for (const delivery of ["discarded", "after fallback", "before fallback"]) {
    test(`a live fallback writes one insertion when socket delivery is ${delivery}`, async () => {
      const initial = await put("Handoff.md", "Hello\n");
      const android = await open(initial.path);
      const observer = await open(initial.path);
      const update = new Promise<Uint8Array>((resolve) => android.doc.once("update", resolve));
      const send = android.ws.send.bind(android.ws);
      android.ws.send = () => {};
      android.insert(5, " Android");
      const frameToDeliver = frame(UPDATE, await update);
      if (delivery === "before fallback") {
        send(frameToDeliver);
        await until(() => observer.text === "Hello Android\n", "original socket edit accepted");
        expect(file(initial.path)).toBe("Hello\n");
      }
      const res = await write(initial.path, android.text, initial.hash, android.doc);
      expect(res.status).toBe(200);
      if (delivery === "after fallback") {
        const acks = android.acks;
        send(frameToDeliver);
        await until(() => android.acks > acks, "delayed socket edit accepted");
      }
      await liveFor(s.vault).flush();
      await until(() => observer.text.includes(" Android"), "fallback relayed to the other peer");
      expect(observer.text).toBe("Hello Android\n");
      expect(file(initial.path)).toBe("Hello Android\n");
    });
  }

  test("a live fallback keeps a newer committed edit as a hash conflict", async () => {
    const initial = await put("Handoff.md", "Hello\n");
    const android = await open(initial.path);
    android.ws.send = () => {};
    android.insert(5, " Android");
    const other = await write(initial.path, "Hello PWA\n", initial.hash);
    expect(other.status).toBe(200);
    const conflict = await write(initial.path, "Hello Android\n", initial.hash, android.doc);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ current: { content: "Hello PWA\n" } });
    expect(file(initial.path)).toBe("Hello PWA\n");
  });

  test("a live fallback keeps unpublished changes from another live peer", async () => {
    const initial = await put("Handoff.md", "Hello\n");
    const android = await open(initial.path);
    const other = await open(initial.path);
    android.ws.send = () => {};
    android.insert(5, " Android");
    const snapshot = Buffer.from(Y.encodeStateAsUpdate(android.doc));
    other.insert(0, "PWA: ");
    await until(() => android.text.startsWith("PWA: "), "other peer's update");
    const offline = new Y.Doc({ guid: android.doc.guid });
    Y.applyUpdate(offline, snapshot);
    expect((await write(initial.path, "Hello Android\n", initial.hash, offline)).status).toBe(200);
    offline.destroy();
    await liveFor(s.vault).flush();
    expect(file(initial.path)).toBe("PWA: Hello Android\n");
  });

  test("two people: each sees the other's typing, concurrent edits both go in, and the file is written", async () => {
    await put("Plan.md", "Hello world\n");
    const a = await open("Plan.md");
    const b = await open("Plan.md");
    expect(a.text).toBe("Hello world\n");
    await until(() => b.messages.some((m) => m.t === "presence" && m.people.length === 2), "two people");
    expect(b.messages.findLast((m) => m.t === "presence").people.map((p: any) => p.name)).toEqual(["sam", "sam"]);

    // Both type at once, neither having seen the other's change.
    a.insert(0, "Oh, ");
    b.insert(11, "!");
    await until(() => a.text === "Oh, Hello world!\n" && b.text === a.text, "both changes everywhere");

    // Not on disk yet (a moment after typing stops); "save now" writes it.
    expect(file("Plan.md")).toBe("Hello world\n");
    expect((await save(a)).dirty).toBe(false);
    expect(file("Plan.md")).toBe("Oh, Hello world!\n");

    // Cursors reach the others, as positions in their own copy.
    a.cursor(4);
    await until(() => b.messages.some((m) => m.t === "presence" && m.people.some((p: any) => !p.me && p.cursor)), "a's cursor");
    const cursor = b.messages.findLast((m) => m.t === "presence").people.find((p: any) => !p.me).cursor;
    expect(Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.head), b.doc)!.index).toBe(4);
  });

  test("typing is written by itself a moment after it stops", async () => {
    await put("Auto.md", "a\n");
    const c = await open("Auto.md");
    c.insert(1, "b");
    await until(() => file("Auto.md") === "ab\n", "the write", 3000);
    expect((await c.next("saved")).dirty).toBe(false);
  });

  test("typing that never pauses is still written", async () => {
    await put("Nonstop.md", "a\n");
    const c = await open("Nonstop.md");
    try {
      c.insert(1, "b");
      await until(() => c.messages.some((m) => m.t === "dirty"), "the edit");
      setSystemTime(new Date(Date.now() + 10_000));
      for (let i = 0; i < 8 && file("Nonstop.md") === "a\n"; i++) {
        c.insert(1, "c");
        await Bun.sleep(100);
      }
      expect(file("Nonstop.md")).toContain("cb");
    } finally {
      setSystemTime();
    }
  });

  test("a change made elsewhere is merged in, even over unsaved typing", async () => {
    const note = await put("Merge.md", "one\ntwo\nthree\n");
    const a = await open("Merge.md");
    // Typing at the end, not saved yet.
    a.insert(14, "four\n");
    await until(() => a.acks > 0, "ack");
    // Another device saves an edit to the first line, against the file as it was.
    const res = await s.app.request(`/api/notes/file?path=Merge.md`, {
      method: "PUT",
      headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
      body: JSON.stringify({ content: "ONE\ntwo\nthree\n", base_hash: note.hash }),
    });
    expect(res.status).toBe(200);
    await until(() => a.text === "ONE\ntwo\nthree\nfour\n", "the outside edit");
    await save(a);
    expect(file("Merge.md")).toBe("ONE\ntwo\nthree\nfour\n");

    // An edit straight to the file (Obsidian, Syncthing), found by a scan, while someone types at the start.
    a.insert(0, "# ");
    writeFileSync(join(s.vaultDir, "Merge.md"), "ONE\ntwo\nthree\nfour\nfive\n");
    await s.vault.scan();
    await until(() => a.text === "# ONE\ntwo\nthree\nfour\nfive\n", "the scanned edit");
    await save(a);
    expect(file("Merge.md")).toBe("# ONE\ntwo\nthree\nfour\nfive\n");
  });

  test("typing at the start of the text stays out of the properties when the whole note is rewritten elsewhere", async () => {
    const prose = (word: string) => Array.from({ length: 1000 }, (_, i) => `${word}${i % 7}`).join(" ") + `\n\n---\n\n${word}\n`;
    const note = await put("Rewrite.md", `---\ntags: [a]\n---\n${prose("old")}`);
    const a = await open("Rewrite.md");
    a.insert(a.text.indexOf("old0"), "typed ");
    await until(() => a.messages.some((m) => m.t === "dirty"), "the typing");
    expect((await write("Rewrite.md", `---\ntags: [b]\n---\n${prose("new")}`, note.hash)).status).toBe(200);
    await until(() => a.text.includes("new"), "the rewrite");
    expect(a.text).toBe(`---\ntags: [b]\n---\ntyped ${prose("new")}`);
  });

  test("a todo added while someone types at the end of the note keeps a line of its own", async () => {
    // Which of the two comes first is up to Yjs, so a few rounds.
    for (let i = 0; i < 10; i++) {
      const path = `Append ${i}.md`;
      await put(path, "bring\n");
      const a = await open(path);
      a.insert(6, "typing");
      await until(() => a.acks > 0, "ack");
      const res = await s.app.request("/api/todos", {
        method: "POST",
        headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "cake", path }),
      });
      expect(res.status).toBe(201);
      await until(() => a.text.includes("cake"), "the todo");
      await save(a);
      expect(["bring\ntyping\n- [ ] cake\n", "bring\n- [ ] cake\ntyping"]).toContain(file(path));
      expect(a.text).toBe(file(path));
    }
  });

  test("offline typing syncs on reconnect, also after the server restarts, without doubling anything", async () => {
    await put("Back.md", "abc\n");
    const a = await open("Back.md");
    const b = await open("Back.md");
    // B goes offline and types; A types meanwhile.
    b.close();
    await until(() => b.closed, "b closed");
    b.insert(4, "from b\n");
    a.insert(0, "A: ");
    await until(() => a.acks > 0, "ack");
    // B comes back with the same copy: each gets the other's change.
    await open("Back.md", b.doc);
    await until(() => a.text === "A: abc\nfrom b\n" && clients.at(-1)!.text === a.text, "merged");
    await save(a);

    // The server restarts (the room is gone), while C, offline, holds a copy with typing the room never saw.
    const c = await open("Back.md");
    c.close();
    await until(() => c.closed, "c closed");
    c.insert(0, ">> ");
    for (const cl of clients) cl.close();
    await liveFor(s.vault).flush();
    await until(() => [...liveFor(s.vault).room("Back.md")!.peers.keys()].length === 0, "everyone gone");
    (liveFor(s.vault).room("Back.md") as any).close();
    expect(liveFor(s.vault).room("Back.md")).toBeUndefined();
    // The new room picks up the stored document, so C's copy syncs into it rather than beside it.
    const again = await open("Back.md", c.doc);
    await until(() => again.text === ">> A: abc\nfrom b\n", "c's typing merged once");
    await save(again);
    expect(file("Back.md")).toBe(">> A: abc\nfrom b\n");
  });

  test("a restored note merges offline typing without replaying text saved after disconnect", async () => {
    const path = "Plan.md";
    await put(path, "Plan\n");
    const a = await open(path);
    const b = await open(path);
    a.insert(a.text.length, "Saved before trash\n");
    await until(() => b.text === a.text, "edit reached other client");
    a.close();
    await until(() => a.closed, "a closed without receiving the save");
    await save(b);
    expect(file(path)).toBe("Plan\nSaved before trash\n");
    a.insert(a.text.length, "Typed offline 🙂\n");

    const { trashed_to } = await s.vault.trash(path);
    await b.next("gone");
    expect((await post("/api/notes/trash/restore", { path: trashed_to })).status).toBe(200);

    const again = await open(path, a.doc);
    await save(again);
    expect(file(path)).toBe("Plan\nSaved before trash\nTyped offline 🙂\n");
  });

  test("a trashed folder's live state follows a numbered restore, not a note that reuses the path", async () => {
    const path = "Folder/Plan.md";
    await s.vault.create("Folder", "Plan", "original\n");
    const a = await open(path);
    const { trashed_to } = await s.vault.trash("Folder");
    await a.next("gone");
    await s.vault.create("Folder", "Plan", "replacement\n");
    const replacement = await open(path);
    expect(replacement.doc.guid).not.toBe(a.doc.guid);
    expect(replacement.text).toBe("replacement\n");

    expect(await s.vault.restore(trashed_to)).toEqual({ path: "Folder 1", notes: 1 });
    const restored = await open("Folder 1/Plan.md");
    expect(restored.doc.guid).toBe(a.doc.guid);
    expect(restored.text).toBe("original\n");
  });

  test("assistants and other sites' pages don't get live editing", async () => {
    await put("Mine.md", "x\n");
    const mcp = s.auth.issueToken("assistant", "abc123", "mcp");
    expect((await s.app.request(`/api/live?path=Mine.md`, { headers: { authorization: `Bearer ${mcp}` } })).status).toBe(403);
    // A socket carries the session cookie from any page: only Sink's own may open one with it.
    const session = s.auth.issueToken("web", "abc123");
    const cookie = `sink_session=${session}`;
    const upgrade = { upgrade: "websocket", connection: "upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
    expect((await fetch(`http://localhost:${s.server.port}/api/live?path=Mine.md`, { headers: { ...upgrade, cookie, origin: "https://evil.test" } })).status).toBe(403);
    // A plain GET (a client asking whether live editing is here, after its socket failed) sends no Origin.
    expect((await fetch(`http://localhost:${s.server.port}/api/live?path=Mine.md`, { headers: { cookie } })).status).toBe(426);
    expect((await fetch(`http://localhost:${s.server.port}/api/live?path=Gone.md`, { headers: { cookie } })).status).toBe(404);
  });

  test("share links: the body only, edits keep the frontmatter, no new properties or images, and editing can be turned off", async () => {
    await put("Trip.md", "---\ntags: [travel]\n---\n# Trip\n![[map.png]]\n");
    const share = (await (await post("/api/notes/share", { path: "Trip.md", editable: true })).json()) as any;
    const owner = await open("Trip.md");
    const viewer = await openShare(share.id);
    const kim = await openShare(share.id, "Kim");
    expect(kim.text).toBe("# Trip\n![[map.png]]\n");
    // Without a name, a visitor only watches: what they type goes nowhere.
    viewer.insert(0, "x");
    await until(() => viewer.acks > 0, "viewer ack");

    // Kim types at the end of the body; the owner sees it after the frontmatter, the viewer too.
    kim.insert(20, "Bring snacks\n");
    await until(() => owner.text === "---\ntags: [travel]\n---\n# Trip\n![[map.png]]\nBring snacks\n", "kim's edit for the owner");
    // The viewer's own stray "x" stays with them alone.
    await until(() => viewer.text === "x# Trip\n![[map.png]]\nBring snacks\n", "kim's edit for the viewer");

    // The owner edits the frontmatter and the body: share links see only the body change.
    owner.delete(4, 1);
    owner.insert(3 + 19, "## ");
    await until(() => kim.text === "## # Trip\n![[map.png]]\nBring snacks\n", "the owner's body edit");
    owner.delete(22, 3);
    await until(() => kim.text === "# Trip\n![[map.png]]\nBring snacks\n", "undone");

    // No new image, no properties: refused, and undone for everyone.
    kim.insert(0, "![[secret.png]]\n");
    expect((await kim.next("refused")).error).toMatch(/images/);
    await until(() => kim.text === "# Trip\n![[map.png]]\nBring snacks\n", "the image undone");
    await save(owner);
    expect(file("Trip.md")).toBe("---\nags: [travel]\n---\n# Trip\n![[map.png]]\nBring snacks\n");
    // Recorded as the last to edit through the link.
    expect(((await (await s.app.request("/api/notes/share?path=Trip.md", { headers: { authorization: `Bearer ${s.token}` } })).json()) as any).edited_by).toBe("Kim");

    // Editing turned off: Kim is told, and what she types goes nowhere.
    await post("/api/notes/share", { path: "Trip.md", editable: false });
    await kim.next("readonly");
    kim.insert(0, "zzz");
    await until(() => kim.acks > 2, "kim ack");
    await save(owner);
    expect(file("Trip.md")).not.toContain("zzz");
    // Sharing stopped: the socket closes.
    await s.app.request("/api/notes/share?path=Trip.md", { method: "DELETE", headers: { authorization: `Bearer ${s.token}` } });
    await viewer.next("gone");
    await until(() => viewer.closed, "viewer closed");
  });

  test("a share without frontmatter can't be given some by typing it", async () => {
    await put("Bare.md", "text\n");
    const share = (await (await post("/api/notes/share", { path: "Bare.md", editable: true })).json()) as any;
    const kim = await openShare(share.id, "Kim");
    kim.insert(0, "---\npublish: true\n---\n");
    expect((await kim.next("refused")).error).toMatch(/properties/);
    await until(() => kim.text === "text\n", "undone");
  });

  test("a note saved and renamed at once isn't taken for deleted, and shows the save", async () => {
    const note = await put("From.md", "old\n");
    const a = await open("From.md");
    const read = s.vault.read.bind(s.vault);
    // The rename is done on disk, and not announced yet, when the room goes to look at what was saved.
    s.vault.read = async (path) => {
      if (path === "From.md") throw new VaultError(404, "note not found");
      return read(path);
    };
    await s.vault.write("From.md", "new\n", note.hash);
    await Bun.sleep(20);
    await s.vault.move("From.md", "To.md");
    await until(() => a.text === "new\n", "the save");
    expect(a.messages.filter((m) => m.t === "gone")).toEqual([]);
  });

  test("moved and deleted notes, and their stored documents", async () => {
    await put("Old.md", "x\n");
    const a = await open("Old.md");
    await post("/api/notes/move", { from: "Old.md", to: "New.md" });
    expect((await a.next("moved")).path).toBe("New.md");
    expect(s.db.query("SELECT path FROM live_docs").all()).toEqual([{ path: "New.md" }]);
    a.insert(0, "y");
    await save(a);
    expect(file("New.md")).toBe("yx\n");
    const del = await s.app.request("/api/notes/file?path=New.md", { method: "DELETE", headers: { authorization: `Bearer ${s.token}` } });
    expect(del.status).toBe(200);
    await a.next("gone");
    expect(liveFor(s.vault).room("New.md")).toBeUndefined();
    expect(s.db.query("SELECT path FROM live_docs").all()).toEqual([{ path: ".trash/New.md" }]);
    await s.vault.deleteForever("New.md");
    expect(s.db.query("SELECT path FROM live_docs").all()).toEqual([]);
  });

  /** The room as it goes when everyone has been away a while. */
  const idle = async (path: string) => {
    const room = liveFor(s.vault).room(path)!;
    await until(() => room.peers.size === 0, "everyone gone");
    await (room as any).closeIfIdle();
    expect(liveFor(s.vault).room(path)).toBeUndefined();
  };
  const share = async (path: string) => (await (await post("/api/notes/share", { path, editable: true })).json()) as { id: string };

  test("a share link's visitor who was away when the room closed syncs what they typed once", async () => {
    await put("Visit.md", "---\nsecret: x\n---\nabc\n");
    const { id } = await share("Visit.md");
    const kim = await openShare(id, "Kim");
    kim.insert(3, " sent");
    await until(() => kim.acks > 1, "ack");
    kim.close();
    await until(() => kim.closed, "kim closed");
    await idle("Visit.md");
    kim.insert(0, "offline ");
    const again = new Client(kim.doc).connect(`${s.ws}/api/public/share/${id}/live?name=Kim`);
    clients.push(again);
    await until(() => again.synced, "sync");
    expect(again.doc.guid).toBe(kim.doc.guid);
    await save(again);
    expect(again.text).toBe("offline abc sent\n");
    expect(file("Visit.md")).toBe("---\nsecret: x\n---\noffline abc sent\n");
  });

  test("an outside edit a share link saw isn't doubled when the note ends up as saved before the room closes", async () => {
    const note = await put("Undo.md", "abc\n");
    const { id } = await share("Undo.md");
    const owner = await open("Undo.md");
    const kim = await openShare(id, "Kim");
    owner.insert(0, "x");
    await until(() => kim.text === "xabc\n", "typing");
    expect((await write("Undo.md", "abc REST\n", note.hash)).status).toBe(200);
    await until(() => kim.text === "xabc REST\n", "the outside edit");
    owner.delete(0, 1);
    await until(() => kim.text === "abc REST\n", "undone");
    for (const c of [owner, kim]) c.close();
    await idle("Undo.md");
    const again = new Client(kim.doc).connect(`${s.ws}/api/public/share/${id}/live?name=Kim`);
    clients.push(again);
    await until(() => again.synced, "sync");
    await save(again);
    expect(file("Undo.md")).toBe("abc REST\n");
    expect(again.text).toBe("abc REST\n");
  });

  test("a note renamed after a restart, before anyone opens one, keeps its live document", async () => {
    await put("Early.md", "x\n");
    const a = await open("Early.md");
    const dir = mkdtempSync(join(tmpdir(), "sink-live-users-"));
    const vault = new Vault(s.db, s.vaultDir);
    new Users(s.db, { db: s.db, vault }, { dir });
    await vault.move("Early.md", "Late.md");
    expect(s.db.query("SELECT path, guid FROM live_docs").all()).toEqual([{ path: "Late.md", guid: a.doc.guid }]);
  });

  test("shutting down writes the text over an outside edit too, and takes in nothing it can't write", async () => {
    await put("Stop.md", "one\n");
    const a = await open("Stop.md");
    const b = await open("Stop.md");
    a.insert(4, "typed\n");
    await until(() => a.acks > 1, "ack");
    writeFileSync(join(s.vaultDir, "Stop.md"), "ONE\n");
    await liveFor(s.vault).stop();
    expect(file("Stop.md")).toBe("ONE\ntyped\n");
    const acks = a.acks;
    a.insert(0, "late ");
    await Bun.sleep(50);
    expect(a.acks).toBe(acks);
    expect(b.text).not.toContain("late");
  });

  test("a room nobody joins closes", async () => {
    await put("Asked.md", "x\n");
    const { id } = await share("Asked.md");
    expect((await s.app.request(`/api/public/share/${id}/live`)).status).toBe(426);
    expect((liveFor(s.vault).room("Asked.md") as any)?.idleTimer).not.toBeNull();
  });

  test("a share link stopped while its socket opens doesn't get in", async () => {
    await put("Race.md", "secret plans\n");
    const { id } = await share("Race.md");
    const read = s.vault.read.bind(s.vault);
    s.vault.read = async (path) => {
      const note = await read(path);
      s.db.query("DELETE FROM shares").run();
      return note;
    };
    const kim = new Client().connect(`${s.ws}/api/public/share/${id}/live?name=Kim`);
    clients.push(kim);
    await until(() => kim.closed, "closed");
    expect(kim.text).toBe("");
  });

  test("a visitor can type into a shared note that's all frontmatter, with no newline after it", async () => {
    await put("Props.md", "---\ntags: [a]\n---");
    const { id } = await share("Props.md");
    const owner = await open("Props.md");
    const kim = await openShare(id, "Kim");
    kim.insert(0, "hi");
    kim.insert(2, " there");
    await until(() => owner.text.endsWith("there"), "kim's typing");
    expect(owner.text).toBe("---\ntags: [a]\n---\nhi there");
    expect(kim.text).toBe("hi there");
  });

  test("a visitor can move an image, or undo deleting one", async () => {
    await put("Move.md", "![[map.png]]\ntext\n");
    const { id } = await share("Move.md");
    const kim = await openShare(id, "Kim");
    kim.delete(0, 13);
    await save(kim);
    kim.insert(5, "![[map.png]]\n");
    await save(kim);
    expect(kim.messages.filter((m) => m.t === "refused")).toEqual([]);
    expect(file("Move.md")).toBe("text\n![[map.png]]\n");
  });

  /** The server dies: the room goes as it is, unwritten. */
  const crash = async (path: string) => {
    const hub = liveFor(s.vault) as any;
    const room = hub.room(path);
    room.closed = true;
    clearTimeout(room.saveTimer);
    hub.rooms.delete(path);
    for (const c of clients) c.close();
    await until(() => clients.every((c) => c.closed), "everyone cut off");
  };

  test("a crash doesn't double what a share link's visitor and the owner both have", async () => {
    await put("Crash.md", "---\nsecret: x\n---\nabc\n");
    const { id } = await share("Crash.md");
    const owner = await open("Crash.md");
    // Typed before the share link's document was made, and after.
    owner.insert(18, "early ");
    await until(() => owner.acks > 1, "ack");
    const kim = await openShare(id, "Kim");
    owner.insert(18, "mine ");
    kim.insert(0, "kim's ");
    await until(() => owner.text === kim.text.replace(/^/, "---\nsecret: x\n---\n") && /mine/.test(kim.text) && /kim/.test(owner.text), "both in step");
    const text = owner.text;
    await crash("Crash.md");
    expect(file("Crash.md")).toBe("---\nsecret: x\n---\nabc\n");
    const back = new Client(kim.doc).connect(`${s.ws}/api/public/share/${id}/live?name=Kim`);
    clients.push(back);
    await until(() => back.synced, "sync");
    const again = await open("Crash.md", owner.doc);
    await save(again);
    expect(again.text).toBe(text);
    expect(file("Crash.md")).toBe(text);
    expect(back.text).toBe(text.slice(18));
    expect(s.db.query("SELECT * FROM live_updates").all()).toEqual([]);
  });

  test("what a crash kept from the file goes in at the next start, among edits made to the file meanwhile", async () => {
    await put("Next.md", "abc\n");
    const { id } = await share("Next.md");
    const kim = await openShare(id, "Kim");
    kim.insert(0, "kim's ");
    await until(() => kim.acks > 1, "ack");
    await crash("Next.md");
    writeFileSync(join(s.vaultDir, "Next.md"), "abc\nfrom elsewhere\n");
    const hub = new LiveHub(s.vault);
    await until(() => !!hub.room("Next.md"), "opened by itself");
    await hub.flush();
    expect(file("Next.md")).toBe("kim's abc\nfrom elsewhere\n");
  });

  test("a crash between writing the file and noting it doesn't double the text", async () => {
    await put("Between.md", "abc\n");
    const { id } = await share("Between.md");
    const kim = await openShare(id, "Kim");
    kim.insert(0, "one ");
    await until(() => kim.acks > 1, "ack");
    writeFileSync(join(s.vaultDir, "Between.md"), "one abc\n");
    kim.insert(0, "two ");
    await until(() => kim.acks > 2, "ack");
    await crash("Between.md");
    const back = await open("Between.md");
    await save(back);
    expect(file("Between.md")).toBe("two one abc\n");
  });

  test("a crash between writing the file and noting it doesn't double the text of a note that isn't shared either", async () => {
    await put("Alone.md", "abc\n");
    const owner = await open("Alone.md");
    owner.insert(0, "one ");
    await until(() => owner.acks > 1, "ack");
    const room = liveFor(s.vault).room("Alone.md") as any;
    room.store = () => {};
    await room.save();
    expect(file("Alone.md")).toBe("one abc\n");
    await crash("Alone.md");
    const back = await open("Alone.md", owner.doc);
    await save(back);
    expect(back.text).toBe("one abc\n");
    expect(file("Alone.md")).toBe("one abc\n");
  });

  test("a shared note's typing is on disk before anyone else has it or it's confirmed, without a wait for the disk each key", async () => {
    await put("Disk.md", "abc\n");
    const { id } = await share("Disk.md");
    const owner = await open("Disk.md");
    const kim = await openShare(id, "Kim");
    const { synchronous } = s.db.query("PRAGMA synchronous").get() as { synchronous: number };
    expect(synchronous).toBe(2);
    const hub = liveFor(s.vault);
    const log = hub.log.bind(hub);
    const kept = new Y.Doc();
    Y.applyUpdate(kept, Y.encodeStateAsUpdate(owner.doc));
    let writes = 0;
    hub.log = (guid, state, body) => {
      writes++;
      if (state) Y.applyUpdate(kept, state);
      return log(guid, state, body);
    };
    const early: string[] = [];
    owner.doc.on("update", () => owner.text.length > kept.getText("t").length && early.push(owner.text));
    const before = kim.acks;
    for (let i = 0; i < 100; i++) {
      kim.insert(i, "x");
      await Bun.sleep(2);
    }
    await until(() => owner.text === "x".repeat(100) + "abc\n" && kim.acks === before + 100, "all of it");
    expect(early).toEqual([]);
    expect(writes).toBeLessThan(25);
  });

  test("a change that can't be kept is neither passed on nor confirmed nor written until it is", async () => {
    await put("Full.md", "abc\n");
    await put("Alone.md", "abc\n");
    const { id } = await share("Full.md");
    const [owner, alone] = [await open("Full.md"), await open("Alone.md")];
    const kim = await openShare(id, "Kim");
    const hub = liveFor(s.vault);
    const log = hub.log;
    hub.log = () => {
      throw new Error("database or disk is full");
    };
    const acks = kim.acks;
    kim.insert(0, "one ");
    kim.insert(4, "two ");
    alone.insert(0, "mine ");
    await until(() => alone.messages.some((m) => m.t === "status" && m.error), "told it can't be saved");
    expect([kim.acks, owner.text]).toEqual([acks, "abc\n"]);
    expect([file("Alone.md"), file("Full.md")]).toEqual(["abc\n", "abc\n"]);
    expect(kim.messages.some((m) => m.t === "status" && m.error)).toBe(true);
    // Someone who comes in now isn't given it either.
    const lee = new Client().connect(`${s.ws}/api/public/share/${id}/live?name=Lee`);
    clients.push(lee);
    await until(() => lee.closed, "sent away");
    expect(lee.text).toBe("");
    hub.log = log;
    await until(() => owner.text === "one two abc\n" && kim.acks === acks + 2, "passed on once it's kept", 4000);
    await save(kim);
    await save(alone);
    expect([file("Alone.md"), file("Full.md")]).toEqual(["mine abc\n", "one two abc\n"]);
  });

  /** The database fails to index notes (and to keep live documents, with `all`), though files can be written. */
  const failIndexing = (all = false) => {
    const { vault } = s;
    const hub = liveFor(vault);
    const { index } = vault as any;
    const { store, log } = hub;
    const full = () => {
      throw new Error("attempt to write a readonly database");
    };
    (vault as any).index = full;
    if (all) hub.store = hub.log = full;
    return () => {
      (vault as any).index = index;
      Object.assign(hub, { store, log });
    };
  };

  for (const shared of [true, false])
    test(`a database that can't be written for a while doubles nothing (${shared ? "shared" : "not shared"})`, async () => {
      await put("Readonly.md", "abc\n");
      const owner = await open("Readonly.md");
      const typist = shared ? await openShare((await share("Readonly.md")).id, "Kim") : owner;
      s.db.exec("PRAGMA query_only = ON");
      typist.insert(0, "one ");
      await until(() => typist.messages.some((m) => m.t === "status" && m.error), "can't save");
      owner.send({ t: "save" });
      await owner.next("saved");
      typist.insert(4, "two ");
      expect(file("Readonly.md")).toBe("abc\n");
      s.db.exec("PRAGMA query_only = OFF");
      await until(() => owner.text === "one two abc\n", "passed on", 4000);
      await save(owner);
      expect([file("Readonly.md"), owner.text, typist.text]).toEqual(Array(3).fill("one two abc\n"));
    });

  for (const edited of [false, true])
    test(`a write that landed though indexing it failed isn't taken for someone else's${edited ? ", nor when edited since" : ""}`, async () => {
      await put("Landed.md", "abc\n");
      const owner = await open("Landed.md");
      const recover = failIndexing();
      owner.insert(0, "one ");
      await until(() => owner.text === "one abc\n" && file("Landed.md") === "one abc\n", "written");
      // Again, with more typed: it mustn't forget that the first got there.
      await owner.next("status");
      owner.insert(4, "two ");
      await owner.next("status", 6000);
      expect(file("Landed.md")).toBe("one abc\n");
      if (edited) writeFileSync(join(s.vaultDir, "Landed.md"), "one abc\nadded\n");
      recover();
      await save(owner);
      const text = `one two abc\n${edited ? "added\n" : ""}`;
      await until(() => owner.text === text, "one copy");
      expect(file("Landed.md")).toBe(text);
    }, 10_000);

  test("storage that's gone for a while doesn't pile up copies of the note, and gets all of it once it's back", async () => {
    await put("Gone.md", "abc\n");
    const owner = await open("Gone.md");
    const room = liveFor(s.vault).room("Gone.md")!;
    const { read, write } = s.vault;
    let writes = 0;
    s.vault.write = async () => {
      writes++;
      throw new VaultError(503, "notes storage unavailable");
    };
    s.vault.read = async () => {
      throw new VaultError(503, "notes storage unavailable");
    };
    for (let i = 0; i < 5; i++) {
      owner.insert(i, String(i));
      await until(() => owner.text.length === room.doc.getText("t").length, "there");
      await room.save();
    }
    expect(writes).toBe(1);
    expect((room as any).tried.text).toBe("0abc\n");
    Object.assign(s.vault, { read, write });
    await save(owner);
    expect(file("Gone.md")).toBe("01234abc\n");
    expect((room as any).tried).toBeNull();
  });

  test("a crash with the database failing doesn't double what was typed", async () => {
    await put("Crash.md", "abc\n");
    const owner = await open("Crash.md");
    const recover = failIndexing(true);
    owner.insert(0, "one ");
    await until(() => owner.messages.some((m) => m.t === "status" && m.error), "can't save");
    recover();
    // Another server on the same files, as after a crash: the first one's room never gets to write.
    const vault = new Vault(s.db, s.vaultDir);
    const room = await liveFor(vault).open("Crash.md");
    Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(owner.doc));
    expect(room.doc.getText("t").toString()).toBe("one abc\n");
  });

  test("an outside edit that couldn't be kept is tried again by itself", async () => {
    await put("Outside.md", "abc\n");
    const owner = await open("Outside.md");
    const hub = liveFor(s.vault);
    const { store } = hub;
    hub.store = () => {
      throw new Error("database or disk is full");
    };
    owner.insert(0, "one ");
    writeFileSync(join(s.vaultDir, "Outside.md"), "abc\nadded\n");
    await until(() => owner.messages.some((m) => m.t === "status" && m.error), "can't save");
    expect(owner.text).toBe("one abc\n");
    hub.store = store;
    // Nobody types or asks for a save: the room's own retry has to do it.
    await until(() => file("Outside.md") === "one abc\nadded\n" && !hub.room("Outside.md")!.dirty, "written", 12_000);
    expect(owner.text).toBe("one abc\nadded\n");
  }, 20_000);

  test("visitors who couldn't be let in don't take up a share link's places", async () => {
    await put("Doors.md", "abc\n");
    const { id } = await share("Doors.md");
    const owner = await open("Doors.md");
    const hub = liveFor(s.vault);
    const { store } = hub;
    hub.store = () => {
      throw new Error("database or disk is full");
    };
    const refused = Array.from({ length: 60 }, () => new Client().connect(`${s.ws}/api/public/share/${id}/live?name=Kim`));
    clients.push(...refused);
    await until(() => refused.every((c) => c.closed), "all sent away", 5000);
    expect(refused[0]!.messages[0]).toMatchObject({ t: "refused", status: 503 });
    expect(hub.room("Doors.md")!.peers.size).toBe(1);
    hub.store = store;
    const kim = await openShare(id, "Kim");
    kim.insert(0, "hi ");
    await until(() => owner.text === "hi abc\n", "let in");
  });

  test("a write that couldn't be noted is, later", async () => {
    await put("Noted.md", "abc\n");
    const owner = await open("Noted.md");
    const hub = liveFor(s.vault);
    const store = hub.store;
    hub.store = () => {
      throw new Error("database or disk is full");
    };
    owner.insert(0, "one ");
    await until(() => owner.messages.some((m) => m.t === "status" && m.error), "can't save");
    hub.store = store;
    await save(owner);
    expect(file("Noted.md")).toBe("one abc\n");
    expect(hub.room("Noted.md")!.dirty).toBe(false);
    expect(s.db.query("SELECT * FROM live_updates").all()).toEqual([]);
  });

  describe("properties stay out of a share link while their block is broken", () => {
    const PROPS = "---\nsecret: hunter2\ntags: [a]\n---\n";
    const setup = async (path: string, body = "abc\n") => {
      await put(path, PROPS + body);
      const { id } = await share(path);
      const owner = await open(path);
      const kim = await openShare(id, "Kim");
      const seen: string[] = [];
      kim.doc.getText("t").observe(() => seen.push(kim.text));
      const page = async () => ((await (await s.app.request(`/api/public/share/${id}`)).json()) as any).content as string;
      return { id, owner, kim, seen, page };
    };

    test("the closing line joined to the next by a Backspace, and split again", async () => {
      const { id, owner, kim, seen, page } = await setup("Join.md");
      owner.delete(PROPS.length - 1, 1);
      kim.insert(3, "!");
      await until(() => owner.text.endsWith("abc!\n") && kim.text === "abc!\n", "both");
      await save(owner);
      expect(file("Join.md")).toBe(PROPS.slice(0, -1) + "abc!\n");
      expect(await page()).toBe("abc!\n");
      // The old way of saving, meanwhile, keeps what's hidden too.
      const { hash } = (await (await s.app.request(`/api/public/share/${id}`)).json()) as any;
      const res = await s.app.request(`/api/public/share/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "abc!?\n", base_hash: hash, name: "Kim" }) });
      expect(res.status).toBe(200);
      expect(file("Join.md")).toBe(PROPS.slice(0, -1) + "abc!?\n");
      await until(() => owner.text.endsWith("!?\n"), "the owner has it");
      // Also with the room gone and nobody to ask.
      for (const c of clients) c.close();
      await until(() => clients.every((c) => c.closed), "closed");
      await idle("Join.md");
      expect(await page()).toBe("abc!?\n");
      const again = await open("Join.md", owner.doc);
      const lee = await openShare(id, "Lee");
      expect(lee.text).toBe("abc!?\n");
      again.insert(PROPS.length - 1, "\n");
      lee.insert(0, "Hi ");
      await until(() => again.text === PROPS + "Hi abc!?\n" && lee.text === "Hi abc!?\n", "whole again");
      again.delete(4, 7);
      again.insert(PROPS.length - 7, "x");
      await until(() => lee.text === "xHi abc!?\n", "in step");
      expect(seen.join()).not.toMatch(/hunter2|tags/);
    });

    test("a visitor typing at the start, and closing the block themselves", async () => {
      const { owner, kim, seen } = await setup("Close.md");
      owner.delete(PROPS.length - 1, 1);
      await until(() => owner.acks > 1, "ack");
      kim.insert(0, "x");
      await until(() => owner.text.includes("xabc"), "typed");
      kim.insert(0, "\n");
      await until(() => owner.text === PROPS + "xabc\n" && kim.text === "xabc\n", "closed");
      kim.insert(0, "y");
      await until(() => owner.text === PROPS + "yxabc\n", "typed after it");
      expect(kim.messages.filter((m) => m.t === "refused")).toEqual([]);
      expect(seen.join()).not.toContain("hunter2");
    });

    test("deleted from the top a letter at a time, a room later too, until it's all gone", async () => {
      const { id, owner, kim, seen, page } = await setup("Top.md");
      for (let i = 0; i < 9; i++) owner.delete(0, 1);
      await save(owner);
      expect(await page()).toBe("abc\n");
      for (const c of clients) c.close();
      await until(() => clients.every((c) => c.closed), "closed");
      await idle("Top.md");
      expect(await page()).toBe("abc\n");
      const again = await open("Top.md", owner.doc);
      const lee = await openShare(id, "Lee");
      expect(lee.text).toBe("abc\n");
      again.delete(0, PROPS.length - 9);
      again.insert(0, "Title: mine\n");
      await until(() => lee.text === "Title: mine\nabc\n", "text for everyone");
      expect(seen.join() + kim.text).not.toMatch(/ret|hunter2|tags/);
    });

    test("deleted from the end a letter at a time", async () => {
      const { owner, kim, seen } = await setup("End.md");
      for (let i = PROPS.length - 1; i >= 0; i--) owner.delete(i, 1);
      owner.insert(0, "new ");
      await until(() => kim.text === "new abc\n", "gone");
      expect(seen.join()).not.toMatch(/secret|tags/);
    });

    test("two people replace it at once", async () => {
      const { owner, kim, seen, page } = await setup("Two.md");
      const other = await open("Two.md");
      const swap = (c: Client, text: string) =>
        c.doc.transact(() => {
          c.delete(0, PROPS.length);
          c.insert(0, text);
        });
      swap(owner, "---\nsecret: hunter3\n---\n");
      swap(other, "---\nsecret: hunter4\n---\n");
      await until(() => owner.text === other.text && /3[^]*4|4[^]*3/.test(owner.text), "both in");
      kim.insert(0, "x");
      await until(() => owner.text.endsWith("xabc\n"), "kim's");
      expect(kim.text).toBe("xabc\n");
      await save(owner);
      expect(await page()).toBe("xabc\n");
      expect(seen.join()).not.toContain("hunter");
    });

    test("replaced while someone types at the start of the body", async () => {
      const { owner, kim, seen } = await setup("Swap.md");
      owner.close();
      await until(() => owner.closed, "owner away");
      kim.insert(0, "x");
      await until(() => kim.acks > 1, "ack");
      owner.doc.transact(() => {
        owner.delete(0, PROPS.length);
        owner.insert(0, "---\nsecret: hunter3\n---\n");
      });
      const again = await open("Swap.md", owner.doc);
      await until(() => /x/.test(again.text), "kim's typing");
      kim.insert(kim.text.length, "end\n");
      await until(() => again.text.endsWith("abc\nend\n"), "in step");
      expect(kim.text).toMatch(/^x?abc\nend\n$/);
      expect(seen.join()).not.toContain("hunter");
    });

    test("a visitor's own text that looks like properties is just text", async () => {
      const { owner, kim } = await setup("Yaml.md");
      kim.insert(0, "---\nexample: 1\n---\n");
      await until(() => owner.text === PROPS + "---\nexample: 1\n---\nabc\n", "in");
      owner.insert(owner.text.length, "end\n");
      await until(() => kim.text === "---\nexample: 1\n---\nabc\nend\n", "still theirs");
    });

    test("a line across the body closes it instead", async () => {
      const { owner, kim, seen } = await setup("Rule.md", "abc\n\n---\nend\n");
      owner.delete(PROPS.length - 1, 1);
      await until(() => owner.acks > 1, "ack");
      kim.insert(3, " def");
      await until(() => owner.text.includes("abc def"), "typed");
      expect(kim.text).toBe("abc def\n\n---\nend\n");
      // That line is read as properties now, so these are still refused.
      kim.insert(7, "\npublish: true");
      expect((await kim.next("refused")).error).toMatch(/properties/);
      expect(seen.join()).not.toContain("hunter2");
    });

    test("joined outside Sink, in a note no room has had", async () => {
      await put("Cold.md", PROPS.slice(0, -1) + "abc\n");
      const { id } = await share("Cold.md");
      expect(((await (await s.app.request(`/api/public/share/${id}`)).json()) as any).content).toBe("abc\n");
    });

    test("joined outside Sink with the note open, with \\r\\n line ends", async () => {
      const { kim, page, seen } = await setup("Crlf.md");
      writeFileSync(join(s.vaultDir, "Crlf.md"), (PROPS.slice(4, -1) + "abc\nmore\n").replaceAll("\n", "\r\n"));
      expect(await page()).toBe("abc\r\nmore\r\n");
      await until(() => kim.text === "abc\nmore\n", "kim");
      expect(seen.join()).not.toContain("hunter2");
    });
  });

  test("one image that isn't allowed doesn't take a visitor's offline typing with it", async () => {
    await put("Part.md", "---\nsecret: x\n---\none two\n![[map.png]]\n");
    const { id } = await share("Part.md");
    const owner = await open("Part.md");
    const kim = await openShare(id, "Kim");
    kim.close();
    await until(() => kim.closed, "closed");
    kim.insert(3, " and a half");
    kim.delete(0, 1);
    kim.insert(0, "O");
    kim.insert(kim.text.length, "before ![[secret.png]] after ![x](other.png)\n![[map.png]]\n");
    // Brackets around what was there already: only the brackets go.
    kim.insert(kim.text.indexOf("two") + 3, "]]");
    kim.insert(kim.text.indexOf("two"), "![[");
    const again = new Client(kim.doc).connect(`${s.ws}/api/public/share/${id}/live?name=Kim`);
    clients.push(again);
    expect((await again.next("refused")).error).toMatch(/images/);
    const want = "One and a half two\n![[map.png]]\nbefore  after \n![[map.png]]\n";
    await until(() => again.text === want && owner.text === "---\nsecret: x\n---\n" + want, "the rest kept");
    again.insert(0, "> ");
    await save(owner);
    expect(file("Part.md")).toBe("---\nsecret: x\n---\n> " + want);
    // Taking one out mustn't leave another.
    again.insert(0, "![[![[a.png]]b.png]]");
    await again.next("refused");
    await until(() => again.text === "> " + want, "undone");
  });

  test("a client that comes back in the middle of a rename, or after it, gets the note where it went", async () => {
    await put("Old.md", "abc\n");
    const { id } = await share("Old.md");
    const during: Promise<unknown>[] = [];
    const get = async (url: string, headers = {}) => s.app.request(url, { headers });
    const results: number[] = [];
    const fsMove = s.vault.move("Old.md", "New.md");
    for (let i = 0; i < 30; i++) {
      during.push(
        get("/api/live?path=Old.md", { authorization: `Bearer ${s.token}` }).then((r) => results.push(r.status)),
        get(`/api/public/share/${id}`, { "cf-connecting-ip": `10.0.0.${i}` }).then((r) => results.push(r.status === 200 ? 426 : r.status)),
      );
      await new Promise((r) => setImmediate(r));
    }
    await fsMove;
    await Promise.all(during);
    expect(new Set(results)).toEqual(new Set([426]));
    const back = await open("Old.md");
    expect((await back.next("moved")).path).toBe("New.md");
    back.insert(0, "x");
    await save(back);
    expect(file("New.md")).toBe("xabc\n");
    // Something else is there now: that's what's asked for. And a note that's gone is gone.
    await put("Old.md", "other\n");
    expect((await open("Old.md")).text).toBe("other\n");
    await s.vault.trash("New.md");
    await s.vault.trash("Old.md");
    expect((await get("/api/live?path=Old.md", { authorization: `Bearer ${s.token}` })).status).toBe(404);
    expect((await get(`/api/public/share/${id}`)).status).toBe(404);
  });

  test("a note read as it's renamed and another takes its name isn't listed as that one", async () => {
    const at = (path: string) => join(s.vaultDir, path);
    // Reading a pipe waits for whoever writes it.
    Bun.spawnSync(["mkfifo", at("Old.md")]);
    const read = s.vault.read("Old.md");
    await Bun.sleep(50);
    renameSync(at("Old.md"), at("New.md"));
    writeFileSync(at("Old.md"), "another\n");
    await Bun.write(at("New.md"), "first\n");
    const note = await read;
    expect(note.content).toBe("another\n");
    expect(s.db.query("SELECT hash FROM notes WHERE path = 'Old.md'").get()).toEqual({ hash: note.hash });
  });

  test("a live save that waits for a room as it closes isn't told the note was deleted", async () => {
    const { hash } = await put("Closing.md", "abc\n");
    const c = await open("Closing.md");
    const room = liveFor(s.vault).room("Closing.md") as any;
    c.close();
    await until(() => c.closed, "closed");
    c.insert(0, "x");
    const update = Y.encodeStateAsUpdate(c.doc);
    room.close();
    expect((await room.saveFallback("Closing.md", "xabc\n", hash, c.doc.guid, update)).hash).toBeTruthy();
    expect(file("Closing.md")).toBe("xabc\n");
    const err = await room.saveFallback("Closing.md", "yabc\n", hash, c.doc.guid, update).catch((e: unknown) => e);
    expect(err.status).toBe(409);
    expect(err.current.content).toBe("xabc\n");
  });

  test("a share link full of readers doesn't keep the owner out", async () => {
    await put("Popular.md", "x\n");
    const { id } = await share("Popular.md");
    for (let i = 0; i < 50; i++) await openShare(id);
    const late = new Client().connect(`${s.ws}/api/public/share/${id}/live`);
    clients.push(late);
    expect((await late.next("refused")).status).toBe(503);
    const owner = await open("Popular.md");
    owner.insert(0, "y");
    expect((await save(owner)).dirty).toBe(false);
  });

  test("an editable share link's visitor can paste an image in, and only an image", async () => {
    await put("Pics.md", "text\n");
    const share = (await (await post("/api/notes/share", { path: "Pics.md", editable: true })).json()) as any;
    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (ch) => ch.charCodeAt(0));
    const upload = (bytes: Uint8Array, name: string, id = share.id) => {
      const form = new FormData();
      form.set("file", new File([bytes], name));
      return s.app.request(`/api/public/share/${id}/attachment`, { method: "POST", body: form });
    };
    // Not an image, whatever it's called.
    expect((await upload(new TextEncoder().encode("<script>"), "x.png")).status).toBe(400);
    const res = await upload(png, "whatever.html");
    expect(res.status).toBe(201);
    const { embed } = (await res.json()) as { embed: string };
    expect(embed).toMatch(/^!\[\[Pasted image \d{14} [\w-]{6}\.png\]\]$/);
    const name = embed.slice(3, -2);
    // Served at once (a live edit can show it before the note is written), and the visitor's edit may embed it.
    expect((await s.app.request(`/api/public/share/${share.id}/attachment?name=${encodeURIComponent(name)}`)).status).toBe(200);
    const kim = await openShare(share.id, "Kim");
    kim.insert(5, embed + "\n");
    await save(kim);
    expect(file("Pics.md")).toBe(`text\n${embed}\n`);
    expect(kim.messages.some((m) => m.t === "refused")).toBe(false);
    // A read-only link takes no uploads.
    await post("/api/notes/share", { path: "Pics.md", editable: false });
    expect((await upload(png, "a.png")).status).toBe(404);
  });
});

test("diffDelta turns one text into the other", () => {
  for (const [a, b] of [
    ["", "abc"],
    ["abc", ""],
    ["one two three", "one 2 three four"],
    ["😀 emoji", "😃 emoji"],
  ] as const) {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, a);
    doc.getText("t").applyDelta(diffDelta(a, b));
    expect(doc.getText("t").toString()).toBe(b);
  }
});

test("diffDelta takes a rewrite of a long text without stalling, and still keeps what the two share", () => {
  let seed = 1;
  const random = (n: number) => (seed = (seed * 1664525 + 1013904223) >>> 0) % n;
  const words = "the quick brown fox jumps over a lazy dog while seven boats drift past".split(" ");
  const line = () => Array.from({ length: 12 }, () => words[random(words.length)]).join(" ");
  const prose = () => Array.from({ length: 400 }, line).join("\n");
  const apply = (a: string, delta: ReturnType<typeof diffDelta>) => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, a);
    doc.getText("t").applyDelta(delta);
    return doc.getText("t").toString();
  };
  const [a, b] = [`${prose()}\nKept 😀 line\n${prose()}`, `${prose()}\nKept 😀 line\n${prose()}`];
  const start = performance.now();
  const delta = diffDelta(a, b);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(apply(a, delta)).toBe(b);
  let at = 0;
  const kept = delta.some((d) => {
    const from = at;
    if (!("insert" in d)) at += "retain" in d ? d.retain : d.delete;
    return "retain" in d && a.slice(from, at).includes("Kept 😀 line");
  });
  expect(kept).toBe(true);

  // Edits far apart in a long text stay separate.
  const c = a.replace("Kept 😀", "Kept 😃");
  expect(diffDelta(a, `new 😀 start\n${c}\nnew end`).reduce((n, d) => n + ("insert" in d ? d.insert.length : "delete" in d ? d.delete : 0), 0)).toBe(25);
});
