import { expect } from "bun:test";
import type { BrowserContext, Page, WebSocketRoute } from "playwright-core";
import { join } from "node:path";
import { Auth } from "../server/src/auth";
import { openDb } from "../server/src/db";
import { eventually, suite } from "./harness";

const s = suite();

/** A profile whose link to the server can be cut (requests fail, the live socket drops) and brought back. */
async function profile(init?: () => void) {
  const context: BrowserContext = await s.browser.profile();
  if (init) await context.addInitScript(init);
  let cut = false;
  const sockets = new Set<WebSocketRoute>();
  await context.route("**/api/**", (route) => (cut ? route.abort() : route.continue()));
  await context.routeWebSocket(/\/api\//, (ws) => {
    if (cut) return void ws.close();
    ws.connectToServer();
    sockets.add(ws);
  });
  return {
    context,
    async open(hash: string) {
      const page = await s.browser.page(context);
      await page.goto(`${s.sink.url}/${hash}`);
      return page;
    },
    async cut() {
      cut = true;
      for (const ws of sockets) await ws.close();
      sockets.clear();
    },
    /** `pages`: told they're online again, as the browser does. */
    async restore(...pages: { evaluate(fn: () => void): Promise<void> }[]) {
      cut = false;
      for (const p of pages) await p.evaluate(() => void window.dispatchEvent(new Event("online")));
    },
  };
}
const editor = ".cm-content";
const count = (text: string | null, word: string) => (text ?? "").split(word).length - 1;

s.it("a todo added offline is kept, and added once when the server is back", async () => {
  const p = await profile();
  const page = await p.open("#/todos");
  await page.locator("#todo-text").waitFor();
  await p.cut();
  await page.locator("#todo-text").fill("feed the cat");
  await page.locator("#todo-add").click();
  await eventually(async () => expect(await page.locator("#sync-status").innerText()).toContain("1 change waiting"));
  expect(await page.locator("#todo-text").inputValue()).toBe("");
  await p.restore(page);
  await eventually(async () => expect(s.sink.read("Todo.md")).toContain("feed the cat"));
  await eventually(async () => expect(await page.locator("#sync-status").innerText()).not.toContain("waiting"));
  await p.restore(page);
  await Bun.sleep(500);
  expect(count(s.sink.read("Todo.md"), "feed the cat")).toBe(1);
});

s.it("a new note written offline survives its tab, and another tab sends it", async () => {
  const p = await profile();
  const page = await p.open("#/new?folder=Offline");
  await page.locator(editor).waitFor();
  await p.cut();
  await page.keyboard.type("# Written offline");
  await eventually(async () => expect(await page.locator("#note-status").innerText()).toMatch(/Can't save|Offline/));
  await page.close();
  await p.restore();
  await p.open("#/notes");
  await eventually(async () => expect(s.sink.read("Offline/Written offline.md")).toBe("# Written offline"));
});

for (const other of [false, true]) {
  s.it(`offline edits to a closed note sync without opening it again${other ? ", but not while another tab has it open" : ""}`, async () => {
    const path = other ? "Offline/Two tabs.md" : "Offline/Closed.md";
    await s.sink.note(path, "# Note\n\nStart");
    const p = await profile();
    const page = await p.open(`#/n/${path}`);
    await page.locator(editor).waitFor();
    await eventually(async () => expect(await page.locator("#note-status").innerText()).toMatch(/Edited|Saved/));
    await Bun.sleep(500);
    await p.cut();
    await page.locator(editor).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" MORE");
    if (other) {
      // A second tab comes online first, with the first still holding those edits in its live document.
      await eventually(async () => expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).toContain("MORE"));
      const second = await s.browser.page(page.context());
      await p.restore();
      await second.goto(`${s.sink.url}/#/notes`);
      await second.locator("#notes-grid .note-card").first().waitFor();
    } else {
      await page.evaluate(() => void (location.hash = "#/notes"));
      await page.locator("#note-screen").waitFor({ state: "hidden" });
      await p.restore(page);
    }
    await eventually(async () => expect(s.sink.read(path)).toContain("MORE"));
    await Bun.sleep(2500);
    expect(s.sink.read(path)).toBe("# Note\n\nStart MORE");
    expect(s.sink.files().filter((f) => f.startsWith(path.slice(0, -3)))).toEqual([path]);
  });
}

s.it("offline edits to a note changed elsewhere become a conflict copy, merged from Settings", async () => {
  const path = "Offline/Clash.md";
  await s.sink.note(path, "# Clash\n\nStart");
  const p = await profile();
  const page = await p.open(`#/n/${path}`);
  await page.locator(editor).waitFor();
  await Bun.sleep(500);
  await p.cut();
  await page.locator(editor).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" mine");
  await page.evaluate(() => void (location.hash = "#/settings"));
  await page.locator("#sync-center", { hasText: path }).waitFor();
  const { hash } = (await s.sink.api(`/notes/file?path=${path}`)) as { hash: string };
  await s.sink.api(`/notes/file?path=${path}`, { method: "PUT", json: { content: "# Clash\n\nStart theirs", base_hash: hash } });
  await p.restore(page);
  const copies = () => s.sink.files().filter((f) => f.includes("Clash (conflict "));
  await eventually(async () => expect(copies()).toHaveLength(1));
  expect(s.sink.read(copies()[0]!)).toBe("# Clash\n\nStart mine");
  expect(s.sink.read(path)).toBe("# Clash\n\nStart theirs");
  await page.locator("[data-sync-review]").click();
  await page.locator("#merge-result").fill("# Clash\n\nStart theirs and mine");
  await page.locator('[data-merge="result"]').click();
  await eventually(async () => expect(copies()).toHaveLength(0));
  expect(s.sink.read(path)).toBe("# Clash\n\nStart theirs and mine");
  await page.locator("#sync-center", { hasText: "Nothing waiting" }).waitFor();
});

const stored = (page: Page, word: string) => page.evaluate((w) => JSON.stringify({ ...localStorage }).includes(w), word);
const home = async (page: Page) => {
  await page.evaluate(() => void (location.hash = "#/notes"));
  await page.locator("#note-screen").waitFor({ state: "hidden" });
};
const board = (elements: object[] = []) =>
  `---\n\nexcalidraw-plugin: parsed\ntags: [excalidraw]\n\n---\n\n# Excalidraw Data\n\n## Text Elements\n\n%%\n## Drawing\n\`\`\`json\n${JSON.stringify({ elements, appState: {}, files: {} }, null, "\t")}\n\`\`\`\n%%\n`;

s.it("what's typed after a new note's save lost its reply is sent too", async () => {
  const p = await profile();
  let lose = true;
  await p.context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    await route.fetch();
    await p.cut();
    await route.abort();
  });
  const page = await p.open("#/new?folder=Lost");
  await page.locator(editor).waitFor();
  await page.keyboard.type("# Lost reply");
  await eventually(() => expect(s.sink.read("Lost/Lost reply.md")).toBe("# Lost reply"));
  await page.keyboard.type(" and the important rest");
  await eventually(async () => expect(await stored(page, "important rest")).toBe(true));
  await page.close();
  await p.restore();
  await p.open("#/notes");
  await eventually(() => expect(s.sink.read("Lost/Lost reply.md")).toBe("# Lost reply and the important rest"));
  expect(s.sink.files().filter((f) => f.startsWith("Lost/"))).toHaveLength(1);
});

s.it("a todo the server failed on is tried again without the connection dropping", async () => {
  const p = await profile();
  let bad = true;
  await p.context.route(/\/api\/todos$/, (route) => {
    if (route.request().method() !== "POST" || !bad) return route.fallback();
    bad = false;
    return route.fulfill({ status: 502, body: "" });
  });
  const page = await s.browser.page(p.context);
  await page.clock.install();
  await page.goto(`${s.sink.url}/#/todos`);
  await page.locator("#todo-text").fill("retry me");
  await page.locator("#todo-add").click();
  await eventually(async () => expect(await page.locator("#sync-status").innerText()).toContain("waiting"));
  await eventually(async () => {
    await page.clock.runFor(60_000);
    expect(s.sink.read("Todo.md") ?? "").toContain("retry me");
  });
});

s.it("a connection lost mid-sentence doesn't make a conflict copy of your own note", async () => {
  await s.sink.note("Mid/Mid.md", "# Mid\n\nStart");
  const p = await profile();
  const page = await p.open("#/n/Mid/Mid.md");
  await page.locator(editor).click();
  await Bun.sleep(800);
  await page.keyboard.press("Control+End");
  // Sent, but the server hasn't written it yet when the connection goes.
  await page.keyboard.type(" one");
  await Bun.sleep(300);
  await p.cut();
  await page.keyboard.type(" two");
  await home(page);
  await eventually(() => expect(s.sink.read("Mid/Mid.md")).toContain("one"));
  await p.restore(page);
  await eventually(() => expect(s.sink.read("Mid/Mid.md")).toBe("# Mid\n\nStart one two"));
  expect(s.sink.files().filter((f) => f.startsWith("Mid/"))).toHaveLength(1);
});

s.it("a board's conflict copy is a board, and one opened while its draft is sent shows the draft", async () => {
  const draft = (path: string, base: string, text: string) =>
    [`sink:account-unsaved:${JSON.stringify(["e2e-user", path])}`, JSON.stringify({ base, text, at: 1 })] as const;
  const p = await profile();
  const page = await p.open("#/todos");
  await page.locator("#todo-text").waitFor();
  await s.sink.note("Boards/Plan.excalidraw.md", board());
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), draft("Boards/Plan.excalidraw.md", "old", board([{ id: "mine" }])));
  await page.reload();
  await eventually(() => expect(s.sink.files().filter((f) => /^Boards\/Plan \(conflict.*\.excalidraw\.md$/.test(f))).toHaveLength(1));

  const path = "Boards/Race.excalidraw.md";
  await s.sink.note(path, board());
  const { hash } = (await s.sink.api(`/notes/file?path=${path}`)) as { hash: string };
  const text = { id: "abcdefgh", type: "text", x: 0, y: 0, width: 90, height: 25, text: "DRAFTED", originalText: "DRAFTED", fontSize: 20, fontFamily: 1, version: 1, versionNonce: 1, isDeleted: false, groupIds: [], boundElements: null, seed: 1, angle: 0, strokeColor: "#000", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 1, opacity: 100, textAlign: "left", verticalAlign: "top", containerId: null, lineHeight: 1.25 };
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), draft(path, hash, board([text])));
  await page.close();
  await p.context.route(/\/api\/notes\/file/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    await Bun.sleep(1200);
    await route.fulfill({ response });
  });
  const open = await p.open(`#/n/${path}`);
  await open.locator(".excalidraw canvas").first().waitFor();
  await Bun.sleep(1500);
  const [download] = await Promise.all([open.waitForEvent("download"), open.evaluate(() => document.getElementById("note-download")!.click())]);
  expect(await Bun.file((await download.path())!).text()).toContain("DRAFTED");
});

s.it("without Web Locks or Promise.withResolvers, a closed note's edit is kept when it moves", async () => {
  await s.sink.note("Moveme.md", "# M\n\nStart");
  await s.sink.note("Moved/Other.md", "x");
  const p = await profile(() => {
    Object.defineProperty(navigator, "locks", { value: undefined });
  });
  const page = await p.open("#/n/Moveme.md");
  await page.locator(editor).click();
  await Bun.sleep(800);
  await p.cut();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" EDIT");
  await home(page);
  await p.restore(page);
  await Bun.sleep(1000);
  expect(await stored(page, "EDIT")).toBe(true);
  await page.evaluate(() => {
    const dataTransfer = new DataTransfer();
    const fire = (el: Element, type: string) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    const folder = document.querySelector('[data-drop-folder="Moved"]')!;
    fire(document.querySelector('.note-card[data-path="Moveme.md"]')!, "dragstart");
    fire(folder, "dragover");
    fire(folder, "drop");
  });
  await eventually(() => expect(s.sink.files()).toContain("Moved/Moveme.md"));
  await Bun.sleep(300);
  expect(await stored(page, "EDIT")).toBe(true);

  const old = await profile(() => {
    delete (Promise as { withResolvers?: unknown }).withResolvers;
  });
  await (await old.open("#/n/Moved/Other.md")).locator(editor).waitFor();
});

s.it("the todos badge stays when the list refreshes", async () => {
  await s.sink.api("/todos", { method: "POST", json: { text: "due", due: new Date().toLocaleDateString("sv") } });
  const p = await profile();
  const page = await p.open("#/settings");
  const badge = page.locator("#nav-views .tab-badge");
  await badge.waitFor({ state: "attached" });
  await Bun.sleep(1000);
  await page.locator("#sync-retry").click();
  await Bun.sleep(1500);
  expect(await badge.count()).toBe(1);
});

s.it("a note taken on the home screen offline is kept, and added once", async () => {
  const p = await profile();
  const page = await p.open("#/notes/Quick");
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await p.cut();
  await page.locator("#take-body").click();
  await page.locator("#take-body").fill("Buy stamps");
  await page.locator("#view-title").click();
  await page.locator("#sync-status", { hasText: "1 change waiting" }).waitFor();
  await page.close();
  await p.restore();
  await p.open("#/notes");
  await eventually(() => expect(s.sink.read("Quick/Buy stamps.md")).toBe("# Buy stamps\n"));
  expect(s.sink.files().filter((f) => f.startsWith("Quick/"))).toHaveLength(1);
});

s.it("a note taken after the session ended is kept for signing in again", async () => {
  const p = await profile();
  const page = await p.open("#/notes/Expired");
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  const cookies = await p.context.cookies();
  await p.context.clearCookies();
  await page.locator("#take-body").click();
  await page.locator("#take-body").fill("Call the bank");
  await page.locator("#view-title").click();
  await page.locator("#login").waitFor();
  await p.context.addCookies(cookies);
  await page.reload();
  await eventually(() => expect(s.sink.read("Expired/Call the bank.md")).toBe("# Call the bank\n"));
});

s.it("renaming a folder takes its notes' unsent edits and Recent times along", async () => {
  await s.sink.note("Old name/Note.md", "# N\n\nStart");
  // Without Web Locks (plain http) a closed note's draft waits for the note to be opened.
  const p = await profile(() => {
    Object.defineProperty(navigator, "locks", { value: undefined });
  });
  const page = await p.open("#/n/Old name/Note.md");
  await page.locator(editor).click();
  await Bun.sleep(800);
  await p.cut();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" EDIT");
  await page.evaluate(() => void (location.hash = "#/notes/Old%20name"));
  await page.locator("#note-screen").waitFor({ state: "hidden" });
  await p.restore(page);
  await page.locator('[data-folder-act="rename"]').click();
  await page.locator("dialog input").fill("New name");
  await page.keyboard.press("Enter");
  await eventually(async () => expect(await page.evaluate(() => location.hash)).toBe("#/notes/New%20name"));
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("sink:opened")!)))).toEqual(["New name/Note.md"]);
  await page.locator('.note-card[data-path="New name/Note.md"]').click();
  await eventually(() => expect(s.sink.read("New name/Note.md")).toBe("# N\n\nStart EDIT"));
});

for (const second of ["before", "after"]) {
  s.it(`two tabs' offline edits to one note are both kept, the second typing ${second} the first closes it`, async () => {
    const path = `Both ${second}/Note.md`;
    await s.sink.note(path, "# N\n\nStart");
    const p = await profile();
    const [a, b] = [await p.open(`#/n/${path}`), await p.open(`#/n/${path}`)];
    for (const page of [a, b]) await page.locator("#note-status", { hasText: "Saved" }).waitFor();
    await p.cut();
    const type = async (page: Page, text: string) => {
      await page.locator(editor).click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(text);
    };
    await type(a, " from A");
    if (second === "after") await home(a);
    await type(b, " from B");
    if (second === "before") await home(a);
    await home(b);
    await p.restore(a, b);
    const texts = () => s.sink.files().filter((f) => f.startsWith(`Both ${second}/`)).map((f) => s.sink.read(f)).sort();
    await eventually(() => expect(texts()).toEqual(["# N\n\nStart from A", "# N\n\nStart from B"]));
    await Bun.sleep(1000);
    expect(texts()).toHaveLength(2);
  });
}

s.it("an edit from a tab closed offline survives the note being typed in where it's still open", async () => {
  await s.sink.note("Left/Note.md", "# N\n\nStart");
  const p = await profile();
  const [a, b] = [await p.open("#/n/Left/Note.md"), await p.open("#/n/Left/Note.md")];
  for (const page of [a, b]) await page.locator("#note-status", { hasText: "Saved" }).waitFor();
  await p.cut();
  await b.locator(editor).click();
  await b.keyboard.press("Control+End");
  await b.keyboard.type(" from B");
  await home(b);
  await p.restore(a, b);
  await a.locator("#note-status", { hasText: "Saved" }).waitFor();
  await a.locator(editor).click();
  await a.keyboard.press("Control+End");
  await a.keyboard.type(" from A");
  await eventually(() => expect(s.sink.read("Left/Note.md")).toBe("# N\n\nStart from A"));
  await Bun.sleep(500);
  await home(a);
  await a.evaluate(() => void window.dispatchEvent(new Event("online")));
  const texts = () => s.sink.files().filter((f) => f.startsWith("Left/")).map((f) => s.sink.read(f)).sort();
  await eventually(() => expect(texts()).toEqual(["# N\n\nStart from A", "# N\n\nStart from B"]));
});

for (const open of [true, false]) {
  s.it(`edits made offline follow a folder another device renamed meanwhile (note ${open ? "open" : "closed"})`, async () => {
    const [from, to] = [`Moving ${open}`, `Moved ${open}`];
    await s.sink.note(`${from}/Note.md`, "# Note\n\nStart");
    const p = await profile();
    const page = await p.open(`#/n/${from}/Note.md`);
    await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
    await p.cut();
    await page.locator(editor).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" MORE");
    if (!open) await home(page);
    await s.sink.api("/notes/move", { method: "POST", json: { from, to } });
    await p.restore(page);
    await eventually(() => expect(s.sink.read(`${to}/Note.md`)).toBe("# Note\n\nStart MORE"), 15_000);
    if (open) await eventually(async () => expect(await page.locator("#note-status").innerText()).toBe("Saved"));
    await page.reload();
    await Bun.sleep(2500);
    expect(s.sink.files().filter((f) => f.startsWith("Mov") && f.includes(` ${open}/`))).toEqual([`${to}/Note.md`]);
  }, 45_000);
}

const texts = (folder: string) => s.sink.files().filter((f) => f.startsWith(`${folder}/`)).map((f) => s.sink.read(f)).sort();
const append = async (page: Page, text: string) => {
  await page.locator(editor).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
};
const ready = (page: Page) => page.locator("#note-status", { hasText: /Saved|Edited/ }).waitFor();

s.it("opening a note in a second tab doesn't double what the first is still to send", async () => {
  await s.sink.note("Twice/Note.md", "# N\n\nStart");
  const p = await profile();
  const a = await p.open("#/n/Twice/Note.md");
  await ready(a);
  await Bun.sleep(500);
  await p.cut();
  await append(a, " MORE");
  await eventually(async () => expect(await stored(a, "MORE")).toBe(true));
  // The first tab waits longer and longer between tries, so the second can be up well before it.
  await Bun.sleep(4000);
  await p.restore();
  const b = await p.open("#/n/Twice/Note.md");
  await ready(b);
  await eventually(() => expect(s.sink.read("Twice/Note.md")).toContain("MORE"), 20_000);
  await Bun.sleep(9000);
  expect(texts("Twice")).toEqual(["# N\n\nStart MORE"]);
}, 60_000);

s.it("two tabs that open a note with an unsent edit together add it once", async () => {
  await s.sink.note("Pair/Note.md", "# N\n\nStart");
  const { hash } = (await s.sink.api("/notes/file?path=Pair/Note.md")) as { hash: string };
  const p = await profile();
  const c = await p.open("#/settings");
  await c.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await c.evaluate(([k, v]) => localStorage.setItem(k!, v!), [`sink:account-unsaved:${JSON.stringify(["e2e-user", "Pair/Note.md"])}`, JSON.stringify({ base: hash, text: "# N\n\nStart MORE", at: 4 })]);
  await c.close();
  // The outbox can't send it first.
  await p.context.route(/\/api\/notes\/file/, (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 502, body: "" }) : route.fallback()));
  const pages = await Promise.all([p.open("#/n/Pair/Note.md"), p.open("#/n/Pair/Note.md")]);
  await Promise.all(pages.map(ready));
  await Bun.sleep(3000);
  expect(texts("Pair")).toEqual(["# N\n\nStart MORE"]);
});

s.it("a crashed tab's unsent edit survives the note being saved where it's still open", async () => {
  await s.sink.note("Crash/Note.md", "# N\n\nStart");
  const { hash } = (await s.sink.api("/notes/file?path=Crash/Note.md")) as { hash: string };
  const p = await profile();
  const a = await p.open("#/n/Crash/Note.md");
  await ready(a);
  await Bun.sleep(800);
  // What a tab that ran nothing as it went leaves behind.
  const left = JSON.stringify({ base: hash, text: "# N\n\nStart from B", at: 2, tab: "1-gone" });
  await a.evaluate(([k, v]) => localStorage.setItem(k!, v!), [`sink:account-unsaved:${JSON.stringify(["e2e-user", "Crash/Note.md"])}`, left]);
  await append(a, " from A");
  await eventually(() => expect(s.sink.read("Crash/Note.md")).toBe("# N\n\nStart from A"));
  await Bun.sleep(500);
  await a.evaluate(() => void (location.hash = "#/notes"));
  await a.locator("#note-screen").waitFor({ state: "hidden" });
  await eventually(async () => {
    await a.evaluate(() => void window.dispatchEvent(new Event("online")));
    expect(texts("Crash")).toEqual(["# N\n\nStart from A", "# N\n\nStart from B"]);
  });
});

s.it("another tab sending a new note's older text doesn't write over what its own tab just saved", async () => {
  const p = await profile();
  const a = await p.open("#/new?folder=Race");
  await a.locator(editor).waitFor();
  const b = await p.open("#/settings");
  await b.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await p.cut();
  await a.keyboard.type("# Race");
  await eventually(async () => expect(await stored(a, "# Race")).toBe(true));
  await a.keyboard.type(" and the rest");
  // The reply to the tab's own save is slow, so its older queued text is still there.
  await a.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    await Bun.sleep(3000);
    await route.fulfill({ response });
  });
  await p.restore();
  await eventually(() => expect(texts("Race")).toEqual(["# Race and the rest"]), 20_000);
  await b.evaluate(() => void window.dispatchEvent(new Event("online")));
  await Bun.sleep(5000);
  expect(texts("Race")).toEqual(["# Race and the rest"]);
  expect(await a.locator(editor).innerText()).toContain("and the rest");
}, 60_000);

s.it("a new note typed after the session ended is kept when its tab closes", async () => {
  const p = await profile();
  const a = await p.open("#/new?folder=Ended");
  await a.locator(editor).waitFor();
  const cookies = await p.context.cookies();
  await p.context.clearCookies();
  await a.keyboard.type("# Written signed out");
  await a.locator("#login").waitFor();
  await a.close();
  await p.context.addCookies(cookies);
  await p.open("#/notes");
  await eventually(() => expect(texts("Ended")).toEqual(["# Written signed out"]));
});

s.it("a new note's last words are kept when its tab closes right after them", async () => {
  const p = await profile();
  const a = await p.open("#/new?folder=Gone");
  await a.locator(editor).waitFor();
  await a.keyboard.type("# Typed and gone");
  await a.goto("about:blank");
  await p.open("#/notes");
  await eventually(() => expect(texts("Gone")).toEqual(["# Typed and gone"]));
});

s.it("a conflict copy whose reply was lost isn't made again when the note opens next", async () => {
  await s.sink.note("Copy/Note.md", "theirs");
  const p = await profile();
  const page = await p.open("#/settings");
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [`sink:account-unsaved:${JSON.stringify(["e2e-user", "Copy/Note.md"])}`, JSON.stringify({ base: "old", text: "mine", at: 3 })]);
  let lose = true;
  await p.context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    await route.fetch();
    await route.abort();
  });
  await page.evaluate(() => void (location.hash = "#/n/Copy/Note.md"));
  await ready(page);
  await home(page);
  await page.evaluate(() => void (location.hash = "#/n/Copy/Note.md"));
  await ready(page);
  await Bun.sleep(1500);
  expect(lose).toBe(false);
  expect(texts("Copy")).toEqual(["mine", "theirs"]);
});

s.it("text typed after the network dropped, before the page noticed, survives a reload", async () => {
  await s.sink.note("Dead air.md", "# Dead air\n\nstart\n");
  const context = await s.browser.profile();
  let dead = false;
  // The socket stays open and says nothing, as when the Wi-Fi goes.
  await context.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    const reopened = dead;
    ws.onMessage((m) => {
      if (!dead || reopened) server.send(m);
    });
    server.onMessage((m) => {
      if (!dead || reopened) ws.send(m);
    });
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/n/Dead%20air.md`);
  await page.locator(editor).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("before ");
  await eventually(async () => expect(s.sink.read("Dead air.md")).toContain("before"));
  await eventually(async () => expect(await page.locator("#note-status").innerText()).toBe("Saved"));
  dead = true;
  await page.keyboard.type("after");
  await page.waitForTimeout(300);
  await page.reload();
  await eventually(async () => expect(s.sink.read("Dead air.md")).toContain("before after"));
  expect(count(s.sink.read("Dead air.md"), "after")).toBe(1);
  expect(s.sink.files().filter((f) => f.startsWith("Dead air"))).toEqual(["Dead air.md"]);
});

s.it("a note closed on a dead connection still closes, and its edit follows a rename made meanwhile", async () => {
  await s.sink.note("Asleep/Note.md", "# N\n\nStart");
  const context = await s.browser.profile();
  await context.addInitScript(() => {
    const Real = EventSource;
    window.EventSource = class extends Real {
      constructor(url: string) {
        super(url);
        Object.assign(window, { changes: this });
      }
    };
  });
  let dead = false;
  await context.route("**/api/**", (route) => (dead ? route.abort() : route.continue()));
  // The live socket stays open and says nothing, as when the Wi-Fi goes.
  await context.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => void (dead || server.send(m)));
    server.onMessage((m) => void (dead || ws.send(m)));
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/n/Asleep/Note.md`);
  await page.locator("#note-status", { hasText: "Saved" }).waitFor();
  dead = true;
  await page.evaluate(() => (window as unknown as { changes: EventSource }).changes.close());
  await append(page, " MORE");
  await page.evaluate(() => void (location.hash = "#/notes"));
  await page.locator("#note-screen").waitFor({ state: "hidden", timeout: 15_000 });
  await s.sink.api("/notes/move", { method: "POST", json: { from: "Asleep", to: "Awake" } });
  dead = false;
  // Back online: what's waiting is sent at once, and the change stream takes a few seconds to return.
  await page.evaluate(() => {
    (window as unknown as { changes: EventSource }).changes.dispatchEvent(new Event("error"));
    window.dispatchEvent(new Event("online"));
  });
  await eventually(() => expect(s.sink.read("Awake/Note.md")).toBe("# N\n\nStart MORE"), 15_000);
  expect(texts("Asleep")).toEqual([]);
}, 60_000);

s.it("a todo waiting to be sent isn't added to the account another tab signed in to meanwhile", async () => {
  const db = openDb(join(s.sink.notesDir, "../data/sink.db"));
  const other = new Auth(db).issueToken("other", "someone-else");
  db.close();
  const context = await s.browser.profile();
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/todos`);
  await page.locator("#todo-text").waitFor();
  const waiting = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("sink:outbox:")).length);
  await page.evaluate(() => localStorage.setItem('sink:outbox:["e2e-user","t1"]', JSON.stringify({ kind: "todo", at: 1, body: { text: "only mine", client_id: "t1" } })));
  // Just after the outbox has checked whose session it is.
  await context.route(/\/api\/todos$/, async (route) => {
    if (route.request().method() === "POST") await context.addCookies([{ name: "sink_session", value: other, url: s.sink.url }]);
    await route.continue({ headers: { ...route.request().headers(), cookie: `sink_session=${other}` } });
  });
  const answered = page.waitForResponse((r) => r.url().endsWith("/api/todos") && r.request().method() === "POST");
  await page.reload();
  expect((await answered).status()).toBe(412);
  expect(await waiting()).toBe(1);
});
