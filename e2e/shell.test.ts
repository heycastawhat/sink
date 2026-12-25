import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();

const phone = async (hash: string, width = 360) => {
  const page = await s.browser.open(hash);
  await page.setViewportSize({ width, height: 740 });
  return page;
};
const right = (page: Page, sel: string) => page.locator(sel).last().evaluate((el) => el.getBoundingClientRect().right);

s.it("a folder's buttons, a todo's long note name and the todo field all fit a phone", async () => {
  const title = "Averylongnamewithoutanyspaces".repeat(4);
  await s.sink.note("Work/Projects/a.md", `# ${title}\n\n- [ ] ring the bank\n`);
  const page = await phone("#/notes/Work/Projects");
  await page.locator("#folder-actions m3e-icon-button").last().waitFor();
  expect(await right(page, "#folder-actions m3e-icon-button")).toBeLessThanOrEqual(360);
  await page.goto(`${s.sink.url}/#/todos`);
  await page.locator(".todo-note").waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  const add = await page.locator("#todo-add").evaluate((el) => el.getBoundingClientRect().left);
  expect(await right(page, ".todo-field-text")).toBeLessThanOrEqual(add);
  await page.goto(`${s.sink.url}/#/settings`);
  await page.locator("#scheme").waitFor();
  await eventually(async () => expect(await right(page, "[data-scheme]")).toBeLessThanOrEqual(await right(page, ".setting-card:first-child")));
});

s.it("an address with a stray % still opens the app", async () => {
  const page = await s.browser.open("#/notes/50%");
  await eventually(async () => expect(await page.locator("#view-title").textContent()).toBe("50%"));
});

s.it("shortcuts leave an open dialog alone", async () => {
  await s.sink.note("Binned.md", "# Binned\n");
  await s.sink.api("/notes/file?path=Binned.md", { method: "DELETE" });
  const page = await s.browser.open("#/trash");
  await page.locator("#trash-empty").click();
  await page.locator("dialog[open]").waitFor();
  await page.keyboard.press("n");
  await page.keyboard.press("Control+k");
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => location.hash)).toBe("#/trash");
  expect(await page.locator("dialog[open]").count()).toBe(1);
});

s.it("cancelling a dialog from the New menu gives focus back to its button", async () => {
  const page = await s.browser.open();
  await page.locator("#add-btn").click();
  await page.locator('#new-menu [data-new="folder"]').click();
  await eventually(async () => expect(await page.evaluate(() => document.activeElement?.id)).toBe("dlg-text"));
  await page.keyboard.press("Escape");
  await eventually(async () => expect(await page.evaluate(() => document.activeElement?.id)).toBe("add-btn"));
});

s.it("signing out while the server is out of reach says so instead of looking signed out", async () => {
  const page = await s.browser.open("#/settings");
  await page.locator("#logout").waitFor();
  await page.context().setOffline(true);
  await page.locator("#logout").click();
  await page.locator("m3e-snackbar", { hasText: "Couldn't sign out" }).waitFor({ state: "attached" });
  expect(await page.locator("#login").isVisible()).toBe(false);
});

s.it("a copy button says when the browser has no clipboard, as on plain http", async () => {
  const page = await s.browser.page(await s.browser.profile());
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, "clipboard", { value: undefined }));
  await page.goto(`${s.sink.url}/#/settings`);
  await page.locator("#connect-url-copy").click();
  await page.locator("m3e-snackbar", { hasText: "Couldn't copy" }).waitFor({ state: "attached" });
});

s.it("a menu's last items can be reached in a short window", async () => {
  await s.sink.note("Short.md", "# Short\n");
  const page = await s.browser.open("#/n/Short.md");
  await page.setViewportSize({ width: 740, height: 360 });
  const bottom = (sel: string) => page.locator(sel).evaluate((el) => (el.scrollIntoView({ block: "nearest" }), el.getBoundingClientRect().bottom));
  await page.locator("#note-more").click();
  expect(await bottom("#note-delete")).toBeLessThanOrEqual(360);
  await page.setViewportSize({ width: 1024, height: 360 });
  await page.goto(`${s.sink.url}/#/notes`);
  await page.locator("#add-btn").click();
  expect(await bottom('#new-menu [data-new="template"]')).toBeLessThanOrEqual(360);
});

s.it("a public page's long titles stay on a phone's screen", async () => {
  await s.sink.api("/publish", { method: "PUT", json: { handle: "sam" } });
  await s.sink.note("Public.md", `---\npublish: true\n---\n# ${"Longword".repeat(12)}\n`);
  const page = await s.browser.page(await s.browser.profile(false));
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${s.sink.url}/public/sam`);
  await page.locator("#public-list a").waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

s.it("opening Settings after the session ended goes to the sign-in screen", async () => {
  const page = await s.browser.open();
  await page.locator("#sync-status[data-state=online]").waitFor();
  await page.context().clearCookies();
  await page.evaluate(() => (location.hash = "#/settings"));
  await page.locator("#login").waitFor();
});

s.it("searching from Todos on a wide layout shows the results", async () => {
  await s.sink.note("Zebra.md", "# Zebra\n\nstripes\n");
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "keep", layoutChosen: true } });
  const page = await s.browser.open("#/todos");
  await page.locator("#top-search #search").click();
  await page.keyboard.type("zebr", { delay: 30 });
  await page.locator(".note-card", { hasText: "Zebra" }).waitFor();
  // Still in the box, so typing carries on.
  await page.keyboard.type("a");
  expect(await page.locator("#search").inputValue()).toBe("zebra");
  expect(await page.evaluate(() => location.hash)).toBe("#/notes");
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
});

s.it("a session that ends while Settings is open leads to sign-in, not an empty message", async () => {
  const page = await s.browser.open("#/settings");
  // Everything Settings loads is in, so the button is what finds out.
  await page.locator("#connect-tokens .token-row").first().waitFor();
  await page.locator("#server-info .fact").first().waitFor();
  await page.context().clearCookies();
  await page.locator("#calendar-create").click();
  await page.locator("#login").waitFor();
  expect(await page.locator("m3e-snackbar").count()).toBe(0);
});

s.it("the date in Edit todo fits a phone", async () => {
  await s.sink.note("Due.md", "- [ ] pay the rent 📅 2026-12-30\n");
  const page = await phone("#/todos");
  await page.locator(".todo-text", { hasText: "pay the rent" }).click();
  await page.locator("#dlg-due").waitFor();
  // Whole at 390px, where the two fields sit side by side at 114px each.
  expect(await page.locator("#dlg-due").evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(110);
});

s.it("the top bar shows the folder you're in, however long the path, on a reload too", async () => {
  await s.sink.note("Projects/A folder with quite a long name in it/Second level of long folder/Last folder/x.md", "# x\n");
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "keep" } });
  const page = await s.browser.open(`#/notes/${["Projects", "A folder with quite a long name in it", "Second level of long folder", "Last folder"].map(encodeURIComponent).join("/")}`);
  await page.setViewportSize({ width: 1024, height: 740 });
  for (let i = 0; i < 2; i++) {
    const last = page.locator(".crumb.current", { hasText: "Last folder" });
    await last.waitFor();
    expect(await last.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await right(page, ".crumb")).toBeLessThanOrEqual(await right(page, "#top-crumbs"));
    await page.reload();
  }
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
});
