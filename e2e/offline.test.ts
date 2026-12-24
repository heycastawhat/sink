import { expect } from "bun:test";
import type { BrowserContext, WebSocketRoute } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();

/** A profile whose link to the server can be cut (requests fail, the live socket drops) and brought back. */
async function profile() {
  const context: BrowserContext = await s.browser.profile();
  let cut = false;
  const sockets = new Set<WebSocketRoute>();
  await context.route("**/api/**", (route) => (cut ? route.abort() : route.continue()));
  await context.routeWebSocket(/\/api\//, (ws) => {
    if (cut) return void ws.close();
    ws.connectToServer();
    sockets.add(ws);
  });
  return {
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
