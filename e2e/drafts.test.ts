import { expect } from "bun:test";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { Auth } from "../server/src/auth";
import { openDb } from "../server/src/db";
import { eventually, suite } from "./harness";

const s = suite();
const editor = ".cm-content";
const count = (text: string | null, word: string) => (text ?? "").split(word).length - 1;
const texts = (folder: string) => s.sink.files().filter((f) => f.startsWith(`${folder}/`)).map((f) => s.sink.read(f)).sort();
const append = async (page: Page, text: string) => {
  await page.locator(editor).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
};
const saved = (page: Page) => page.locator("#note-status", { hasText: "Saved" }).waitFor();
const home = async (page: Page) => {
  await page.evaluate(() => void (location.hash = "#/notes"));
  await page.locator("#note-screen").waitFor({ state: "hidden", timeout: 15_000 });
};
const draftKey = (path: string) => `sink:account-unsaved:${JSON.stringify(["e2e-user", path])}`;
const put = (page: Page, path: string, draft: object) =>
  page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [draftKey(path), JSON.stringify(draft)]);
const hashOf = async (path: string) => ((await s.sink.api(`/notes/file?path=${encodeURIComponent(path)}`)) as { hash: string }).hash;

/** A profile whose live socket can stop hearing the server (`deaf`) or lose both ways (`dead`), without closing. */
async function profile() {
  const context = await s.browser.profile();
  const link = { deaf: false, dead: false, cut: false };
  await context.route("**/api/**", (route) => (link.cut ? route.abort() : route.fallback()));
  await context.routeWebSocket(/\/api\/live/, (ws) => {
    if (link.cut) return void ws.close();
    const server = ws.connectToServer();
    ws.onMessage((m) => void (link.dead || server.send(m)));
    server.onMessage((m) => void (link.dead || link.deaf || ws.send(m)));
  });
  return {
    context,
    link,
    async open(hash: string) {
      const page = await s.browser.page(context);
      await page.goto(`${s.sink.url}/${hash}`);
      return page;
    },
  };
}

for (const how of ["reopening the note", "another tab's outbox"]) {
  s.it(`typing the server got but never confirmed, while someone else types, isn't doubled by ${how}`, async () => {
    const path = `Doubled ${how.length}/Note.md`;
    await s.sink.note(path, "# N\n\nStart\n\nEnd");
    const mine = await profile();
    const a = await mine.open(`#/n/${path}`);
    await saved(a);
    const b = await s.browser.open(`#/n/${path}`);
    await saved(b);
    // Someone else typing without a pause, so the server doesn't write the file yet.
    await b.locator(editor).click();
    await b.keyboard.press("Control+Home");
    await b.keyboard.press("End");
    let typing = true;
    const other = (async () => {
      while (typing) {
        await b.keyboard.type("x");
        await Bun.sleep(150);
      }
    })();
    await Bun.sleep(300);
    mine.link.deaf = true;
    await append(a, " MORE");
    await b.locator(editor, { hasText: "MORE" }).waitFor();
    expect(s.sink.read(path)).not.toContain("MORE");
    await a.goto("about:blank");
    mine.link.deaf = false;
    const again = await mine.open(how === "reopening the note" ? `#/n/${path}` : "#/notes");
    await Bun.sleep(3000);
    typing = false;
    await other;
    await Bun.sleep(2500);
    expect(count(s.sink.read(path), "MORE")).toBe(1);
    expect(count(await b.locator(editor).innerText(), "MORE")).toBe(1);
    expect(s.sink.read(path)).toMatch(/^# Nx+\n\nStart\n\nEnd MORE$/);
    expect(texts(path.split("/")[0]!)).toHaveLength(1);
    expect(await again.evaluate((k) => localStorage.getItem(k), draftKey(path))).toBeNull();
  }, 60_000);

  for (const others of [false, true]) {
    s.it(`a network that dies mid-word ${others ? "makes a conflict copy only if someone else changed the note" : "doesn't make a conflict copy of your own note"} (${how})`, async () => {
      const path = `Died ${how.length} ${others}/Note.md`;
      await s.sink.note(path, "# N\n\nStart");
      const mine = await profile();
      const a = await mine.open(`#/n/${path}`);
      await saved(a);
      mine.link.deaf = true;
      await append(a, " one t");
      await eventually(() => expect(s.sink.read(path)).toBe("# N\n\nStart one t"));
      mine.link.dead = true;
      await a.keyboard.type("wo");
      await a.goto("about:blank");
      if (others) {
        await s.sink.api(`/notes/file?path=${encodeURIComponent(path)}`, { method: "PUT", json: { content: "# New\n\nStart one t", base_hash: await hashOf(path) } });
      }
      mine.link.deaf = mine.link.dead = false;
      await mine.open(how === "reopening the note" ? `#/n/${path}` : "#/notes");
      const expected = others ? ["# N\n\nStart one two", "# New\n\nStart one t"] : ["# N\n\nStart one two"];
      await eventually(() => expect(texts(path.split("/")[0]!)).toEqual(expected));
      await Bun.sleep(1000);
      expect(texts(path.split("/")[0]!)).toEqual(expected);
    });
  }
}

s.it("edits synced after a dropped connection aren't added again when the page goes before the file is written", async () => {
  const path = "Synced/Note.md";
  await s.sink.note(path, "# N\n\nStart");
  const mine = await profile();
  const sockets: { close(): Promise<void> }[] = [];
  await mine.context.routeWebSocket(/\/api\/live/, (ws) => {
    if (mine.link.cut) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  const a = await mine.open(`#/n/${path}`);
  await saved(a);
  const b = await s.browser.open(`#/n/${path}`);
  await saved(b);
  mine.link.cut = true;
  for (const ws of sockets) await ws.close();
  await append(a, " MORE");
  await b.locator(editor).click();
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("End");
  let typing = true;
  const other = (async () => {
    while (typing) {
      await b.keyboard.type("x");
      await Bun.sleep(150);
    }
  })();
  mine.link.cut = false;
  await b.locator(editor, { hasText: "MORE" }).waitFor({ timeout: 15_000 });
  await a.goto("about:blank");
  await mine.open("#/notes");
  await Bun.sleep(3000);
  typing = false;
  await other;
  await Bun.sleep(2500);
  expect(s.sink.read(path)).toMatch(/^# Nx+\n\nStart MORE$/);
  expect(texts("Synced")).toHaveLength(1);
}, 60_000);

s.it("a full browser store still keeps the draft, without its document", async () => {
  const path = "Full/Note.md";
  await s.sink.note(path, "# N\n\nStart");
  const mine = await profile();
  const a = await mine.open(`#/n/${path}`);
  await saved(a);
  mine.link.dead = true;
  await a.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (v.length > 200) throw new DOMException("full", "QuotaExceededError");
      set.call(this, k, v);
    };
  });
  await append(a, " MORE");
  await a.goto("about:blank");
  mine.link.dead = false;
  await mine.open("#/notes");
  await eventually(() => expect(texts("Full")).toEqual(["# N\n\nStart MORE"]));
});

s.it("moving a note onto a path that still has a draft keeps both", async () => {
  await s.sink.note("Onto/From.md", "from");
  const mine = await profile();
  const page = await mine.open("#/settings");
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await mine.context.route(/\/api\/auth\/me/, (route) => route.abort());
  await put(page, "Onto/From.md", { base: await hashOf("Onto/From.md"), text: "from edited", at: 2 });
  await put(page, "Onto/To.md", { base: "gone", text: "left behind", at: 1 });
  await s.sink.api("/notes/move", { method: "POST", json: { from: "Onto/From.md", to: "Onto/To.md" } });
  await eventually(async () => expect(await page.evaluate((k) => localStorage.getItem(k), draftKey("Onto/From.md"))).toBeNull());
  await mine.context.unroute(/\/api\/auth\/me/);
  await page.locator("#sync-retry").click();
  await eventually(() => expect(texts("Onto")).toEqual(["from edited", "left behind"]));
});

s.it("a rename heard of late leaves the draft of a newer note with the old name alone", async () => {
  const mine = await profile();
  await mine.context.addInitScript(() => {
    const Real = EventSource;
    window.EventSource = class extends Real {
      constructor(url: string) {
        super(url);
        Object.assign(window, { changes: this });
      }
    };
  });
  await s.sink.note("Late/Note.md", "old");
  const page = await mine.open("#/settings");
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await s.sink.note("Late/Other.md", "other");
  await Bun.sleep(300);
  await mine.context.route(/\/api\/notes\/file/, (route) => (route.request().method() === "PUT" ? route.abort() : route.fallback()));
  await page.evaluate(() => {
    const { changes } = window as unknown as { changes: EventSource };
    changes.close();
    changes.dispatchEvent(new Event("error"));
  });
  await s.sink.api("/notes/move", { method: "POST", json: { from: "Late/Note.md", to: "Late/Renamed.md" } });
  await s.sink.note("Late/Note.md", "new");
  await put(page, "Late/Note.md", { base: await hashOf("Late/Note.md"), text: "new edited", at: Date.now() });
  await page.locator("#sync-status", { hasText: "Synced" }).or(page.locator("#sync-status", { hasText: "waiting" })).waitFor();
  await Bun.sleep(6500);
  await mine.context.unroute(/\/api\/notes\/file/);
  await page.locator("#sync-retry").click();
  await eventually(() => expect(texts("Late")).toEqual(["new edited", "old", "other"]));
}, 40_000);

s.it("a conflict copy whose reply was lost isn't made twice while the note stays open", async () => {
  await s.sink.note("Lost/Note.md", "start");
  const mine = await profile();
  // Saved over REST, as where live editing can't be had.
  await mine.context.routeWebSocket(/\/api\/live/, (ws) => ws.close());
  await mine.context.route(/\/api\/live/, (route) => route.fulfill({ status: 403, body: "" }));
  let lose = true;
  await mine.context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    await route.fetch();
    await route.abort();
  });
  const page = await mine.open("#/n/Lost/Note.md");
  await page.locator("#note-status", { hasText: "Edited" }).waitFor();
  await Bun.sleep(500);
  const base_hash = await hashOf("Lost/Note.md");
  await mine.context.route(/\/api\/notes\/file/, async (route) => {
    if (route.request().method() === "PUT" && lose) await s.sink.api("/notes/file?path=Lost/Note.md", { method: "PUT", json: { content: "theirs", base_hash } }).catch(() => {});
    return route.fallback();
  });
  await append(page, " mine");
  await eventually(() => expect(lose).toBe(false));
  await page.locator("#note-status", { hasText: "Can't save" }).waitFor();
  await page.keyboard.type(" too");
  await eventually(() => expect(texts("Lost")).toEqual(["start mine too", "theirs"]));
  await Bun.sleep(1500);
  expect(texts("Lost")).toEqual(["start mine too", "theirs"]);
});

/** What a server that knows where a note went says (`moved_to`), whatever this one does. */
async function tellsOfMoves(context: Awaited<ReturnType<typeof profile>>["context"], from: string, to: string) {
  await context.route(/\/api\/notes\/file/, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("path") !== from) return route.fallback();
    const response = await route.fetch();
    if (response.ok()) return route.fulfill({ response });
    return route.fulfill({ response, json: { ...((await response.json()) as object), moved_to: to } });
  });
}

s.it("a draft follows its note to where it was moved, and so does an old link", async () => {
  await s.sink.note("Went/From.md", "start");
  const base = await hashOf("Went/From.md");
  await s.sink.api("/notes/move", { method: "POST", json: { from: "Went/From.md", to: "Went/To.md" } });
  const mine = await profile();
  await tellsOfMoves(mine.context, "Went/From.md", "Went/To.md");
  const page = await mine.open("#/todos");
  await page.locator("#todo-text").waitFor();
  await put(page, "Went/From.md", { base, text: "start edited", at: 5 });
  await page.reload();
  await eventually(() => expect(texts("Went")).toEqual(["start edited"]));
  await page.evaluate(() => void (location.hash = "#/n/Went/From.md"));
  await page.locator(editor, { hasText: "start edited" }).waitFor();
  expect(await page.evaluate(() => location.hash)).toBe("#/n/Went/To.md");
  await saved(page);
  await append(page, " more");
  await eventually(() => expect(texts("Went")).toEqual(["start edited more"]));
});

for (const rest of [false, true]) s.it(`an open note edited while offline follows a move the change stream never told of${rest ? ", without live editing" : ""}`, async () => {
  const folder = `Open ${rest}`;
  await s.sink.note(`${folder}/From.md`, "start");
  const mine = await profile();
  await mine.context.addInitScript(() => {
    window.EventSource = class extends EventTarget {} as unknown as typeof EventSource;
  });
  await tellsOfMoves(mine.context, `${folder}/From.md`, `${folder}/To.md`);
  const sockets: { close(): Promise<void> }[] = [];
  await mine.context.routeWebSocket(/\/api\/live/, (ws) => {
    if (mine.link.cut || rest) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  if (rest) await mine.context.route(/\/api\/live/, (route) => (mine.link.cut ? route.abort() : route.fulfill({ status: 403, body: "" })));
  const page = await mine.open(`#/n/${folder}/From.md`);
  await page.locator("#note-status", { hasText: rest ? "Edited" : "Saved" }).waitFor();
  await Bun.sleep(500);
  mine.link.cut = true;
  for (const ws of sockets) await ws.close();
  await append(page, " more");
  await s.sink.api("/notes/move", { method: "POST", json: { from: `${folder}/From.md`, to: `${folder}/To.md` } });
  mine.link.cut = false;
  await page.locator("#note-status", { hasText: /Deleted|Saved|Can't|Offline/ }).waitFor({ timeout: 15_000 });
  await page.keyboard.type("!");
  await eventually(() => expect(texts(folder)).toEqual(["start more!"]), 15_000);
  expect(await page.evaluate(() => location.hash)).toBe(`#/n/${encodeURIComponent(folder)}/To.md`);
}, 45_000);

for (const locks of [true, false]) {
  s.it(`Undo after trashing a closed note brings back its unsent edits (${locks ? "with" : "without"} Web Locks)`, async () => {
    const folder = `Trashed ${locks}`;
    const path = `${folder}/Note.md`;
    await s.sink.note(path, "start");
    const mine = await profile();
    if (!locks) await mine.context.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
    // The card menu is the wide layouts'.
    await s.sink.api("/prefs", { method: "PATCH", json: { layout: "keep" } });
    const page = await mine.open(`#/notes/${encodeURIComponent(folder)}`);
    const card = page.locator(`.note-card[data-path="${path}"]`);
    await card.waitFor();
    await Bun.sleep(500);
    await put(page, path, { base: await hashOf(path), text: "start edited", at: 6 });
    await card.click({ button: "right" });
    await page.locator('[data-card-act="trash"]').last().click();
    await eventually(() => expect(texts(folder)).toEqual([]));
    await page.getByText("Undo").click();
    await card.waitFor();
    if (!locks) await card.click();
    await eventually(() => expect(texts(folder)).toEqual(["start edited"]));
    await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
  });
}

for (const kind of ["a note", "a note saved over REST", "a new note"]) {
  s.it(`${kind} still open after another tab signs in as someone else isn't saved into their account`, async () => {
    const db = openDb(join(s.sink.notesDir, "../data/sink.db"));
    const other = new Auth(db).issueToken("e2e", "someone-else");
    db.close();
    const as = async (path: string, init: RequestInit = {}) => fetch(`${s.sink.url}/api${path}`, { ...init, headers: { authorization: `Bearer ${other}`, "content-type": "application/json" } });
    const path = `Switch ${kind.length}/Note.md`;
    await s.sink.note(path, "mine");
    await as(`/notes/file?path=${encodeURIComponent(path)}`, { method: "PUT", body: JSON.stringify({ content: "mine", base_hash: null }) });
    const mine = await profile();
    const sockets: { close(): Promise<void> }[] = [];
    await mine.context.routeWebSocket(/\/api\/live/, (ws) => {
      if (kind === "a note saved over REST") return void ws.close();
      ws.connectToServer();
      sockets.push(ws);
    });
    if (kind === "a note saved over REST") await mine.context.route(/\/api\/live/, (route) => route.fulfill({ status: 403, body: "" }));
    const page = await mine.open(kind === "a new note" ? "#/new?folder=Switch" : `#/n/${path}`);
    await page.locator(editor).waitFor();
    await Bun.sleep(1000);
    await mine.context.addCookies([{ name: "sink_session", value: other, url: s.sink.url }]);
    for (const ws of sockets) await ws.close();
    await append(page, " secret");
    await Bun.sleep(4000);
    const theirs = (await (await as("/notes")).json()) as { notes: { path: string }[] };
    for (const n of theirs.notes) expect(await (await as(`/notes/file?path=${encodeURIComponent(n.path)}`)).text()).not.toContain("secret");
    // Back as yourself, it's all there.
    await page.goto("about:blank");
    await mine.context.addCookies([{ name: "sink_session", value: s.sink.token, url: s.sink.url }]);
    await mine.open("#/notes");
    await eventually(() => expect(texts(kind === "a new note" ? "Switch" : path.split("/")[0]!)).toEqual([kind === "a new note" ? " secret" : "mine secret"]));
  }, 40_000);
}

s.it("a rename while the editor is cut off doesn't let another tab send its draft as well", async () => {
  await s.sink.note("Twice/Old.md", "Start");
  const mine = await profile();
  const sockets: { close(): Promise<void> }[] = [];
  let down = false;
  await mine.context.routeWebSocket(/\/api\/live/, (ws) => {
    if (down) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  await mine.context.route(/\/api\/live/, (route) => route.fulfill({ status: 502, body: "" }));
  const a = await mine.open("#/n/Twice/Old.md");
  await saved(a);
  down = true;
  for (const ws of sockets) await ws.close();
  await append(a, " MORE");
  await s.sink.api("/notes/move", { method: "POST", json: { from: "Twice/Old.md", to: "Twice/New.md" } });
  await eventually(async () => expect(await a.evaluate((k) => localStorage.getItem(k), draftKey("Twice/New.md"))).not.toBeNull());
  await mine.open("#/notes");
  await Bun.sleep(2500);
  expect(s.sink.read("Twice/New.md")).toBe("Start");
  down = false;
  await eventually(() => expect(s.sink.read("Twice/New.md")).toBe("Start MORE"), 20_000);
  await Bun.sleep(1500);
  expect(texts("Twice")).toEqual(["Start MORE"]);
}, 60_000);

s.it("typing before the first live sync is kept when the page goes", async () => {
  await s.sink.note("Early/Note.md", "Start");
  const mine = await profile();
  let hold = true;
  await mine.context.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => void (hold || server.send(m)));
    server.onMessage((m) => ws.send(m));
  });
  const a = await mine.open("#/n/Early/Note.md");
  await a.locator(editor, { hasText: "Start" }).waitFor();
  await Bun.sleep(500);
  await append(a, " EARLY");
  await a.goto("about:blank");
  expect(s.sink.read("Early/Note.md")).toBe("Start");
  hold = false;
  await mine.open("#/n/Early/Note.md");
  await eventually(() => expect(texts("Early")).toEqual(["Start EARLY"]));
});

s.it("text an older version kept without saying whose it was is offered, not put in by itself", async () => {
  await s.sink.note("Legacy/Note.md", "Start");
  const page = await s.browser.open("#/notes");
  const base = await hashOf("Legacy/Note.md");
  await page.evaluate((v) => localStorage.setItem("sink:unsaved:Legacy/Note.md", v), JSON.stringify({ base, text: "Start old", at: 1 }));
  await page.evaluate(() => void (location.hash = "#/n/Legacy/Note.md"));
  await saved(page);
  await Bun.sleep(2000);
  expect(s.sink.read("Legacy/Note.md")).toBe("Start");
  await page.getByText("Restore", { exact: true }).click();
  await eventually(() => expect(s.sink.read("Legacy/Note.md")).toBe("Start old"));
  expect(await page.evaluate(() => localStorage.getItem("sink:unsaved:Legacy/Note.md"))).toBeNull();
});

s.it("one from before the note changed is offered as a copy, and kept until that's saved", async () => {
  const key = "sink:unsaved:Legacy/Changed.md";
  await s.sink.note("Legacy/Changed.md", "Theirs");
  const page = await s.browser.open("#/notes");
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [key, JSON.stringify({ base: "older", text: "Mine", at: 1 })]);
  await page.route("**/api/notes", (r) => (r.request().method() === "POST" ? r.abort() : r.continue()));
  const copies = () => s.sink.files().filter((f) => f.startsWith("Legacy/Changed (conflict"));
  const open = async () => {
    await page.evaluate(() => void (location.hash = "#/notes"));
    await page.evaluate(() => void (location.hash = "#/n/Legacy/Changed.md"));
    await page.getByText("Save as a copy", { exact: true }).click();
  };
  await open();
  await page.getByText("still in this browser").waitFor();
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).not.toBeNull();
  expect(copies()).toEqual([]);
  await page.unroute("**/api/notes");
  await open();
  await eventually(() => expect(copies().map((f) => s.sink.read(f))).toEqual(["Mine"]));
  expect(s.sink.read("Legacy/Changed.md")).toBe("Theirs");
  await eventually(async () => expect(await page.evaluate((k) => localStorage.getItem(k), key)).toBeNull());
});
