import { expect } from "bun:test";
import type { WebSocketRoute } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();

s.it("a visitor who comes back to a link made read-only meanwhile can't go on typing into nothing", async () => {
  await s.sink.note("Live/Off.md", "# Off\n\nOriginal\n");
  const share = (editable: boolean) => s.sink.api("/notes/share", { method: "POST", json: { path: "Live/Off.md", editable } });
  const { id } = await share(true);
  const page = await s.browser.page(await s.browser.profile(false));
  let socket!: WebSocketRoute;
  let away = false;
  await page.routeWebSocket(/\/live/, (ws) => {
    socket = ws;
    ws.connectToServer().onMessage((msg) => {
      if (!away) ws.send(msg);
    });
  });
  await page.goto(`${s.sink.url}/s/${id}`);
  await page.locator("#share-name-input").fill("Sam");
  await page.locator("#share-name button[type=submit]").click();
  await eventually(async () => expect(await page.locator("#share-status").innerText()).toContain("Saved"));

  away = true;
  await share(false);
  await Bun.sleep(100);
  away = false;
  await socket.close({ code: 1001 });
  await eventually(async () => expect(await page.locator("#editor .cm-content").getAttribute("contenteditable")).toBe("false"));
  await Bun.sleep(300);
  expect(await page.locator("#share-status").innerText()).toContain("Editing was turned off");
});

s.it("changes made elsewhere show up again after a proxy answers for a server that was restarting", async () => {
  await s.sink.note("Live/Before.md", "# Before\n");
  const page = await s.browser.page(await s.browser.profile());
  let refused = 0;
  await page.route("**/api/events", (route) => (refused++ ? route.continue() : route.fulfill({ status: 502, body: "Bad gateway" })));
  await page.goto(`${s.sink.url}/#/notes`);
  await eventually(async () => expect(await page.locator("body").innerText()).toContain("Before"));
  await eventually(async () => expect(refused).toBeGreaterThan(1), 15_000);
  await s.sink.note("Live/After.md", "# Appeared later\n");
  await eventually(async () => expect(await page.locator("body").innerText()).toContain("Appeared later"));
});

s.it("an open note deleted while the browser was offline says so, and keeps what was typed", async () => {
  await s.sink.note("Live/Dropped.md", "# Dropped\n\nStart");
  const context = await s.browser.profile();
  const page = await s.browser.page(context);
  let cut = false;
  const sockets = new Set<WebSocketRoute>();
  await context.route("**/api/**", (route) => (cut ? route.abort() : route.continue()));
  await context.routeWebSocket(/\/api\/live/, (ws) => {
    if (cut) return void ws.close();
    ws.connectToServer();
    sockets.add(ws);
  });
  await page.goto(`${s.sink.url}/#/n/Live/Dropped.md`);
  await page.locator("#note-people .avatar, #note-status", { hasText: "Saved" }).first().waitFor();
  cut = true;
  for (const ws of sockets) await ws.close();
  await page.locator("#note-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" MORE");
  await s.sink.api("/notes/file?path=Live/Dropped.md", { method: "DELETE" });
  cut = false;
  await eventually(async () => expect(await page.locator("#note-status").innerText()).toBe("Deleted elsewhere"));
  await page.keyboard.type(" AND");
  await eventually(() => {
    const kept = s.sink.files().filter((f) => f.startsWith("Live/Dropped"));
    expect(kept.map((f) => s.sink.read(f))).toEqual(["# Dropped\n\nStart MORE AND"]);
  });
});
