import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();
const layout = (id: string) => s.sink.api("/prefs", { method: "PATCH", json: { layout: id, layoutChosen: true } });
const focusedCard = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.path);

s.it("a link and the switcher find a note whose accents were written apart, as on a Mac", async () => {
  const mac = "Résumé.md".normalize("NFD");
  await s.sink.note(mac, "no heading here");
  await s.sink.note("Links.md", "# Links\n\n[[Résumé]]\n\nend");
  const page = await s.browser.open("#/n/Links.md");
  await page.locator("#note-editor .cm-content", { hasText: "Résumé" }).waitFor();
  await page.locator("#note-editor .cm-line", { hasText: "Résumé" }).locator("span", { hasText: "Résumé" }).first().click({ modifiers: ["Control"] });
  await eventually(async () => expect(decodeURIComponent(await page.evaluate(() => location.hash))).toBe(`#/n/${mac}`));
  expect(s.sink.files().filter((f) => f.normalize().startsWith("Résumé"))).toEqual([mac]);
  await page.keyboard.press("Control+k");
  await page.locator(".switcher input").fill("Résumé");
  await page.locator(".switcher-row", { hasText: "sum" }).waitFor();
});

s.it("a note whose first line has an emoji at its 60th character, or a very long heading, saves and saves again", async () => {
  const page = await s.browser.open("#/notes/Emoji");
  await page.locator("#take-body").click();
  await page.locator("#take-body").fill(`${"a".repeat(59)}🐴 and more`);
  await page.locator("#view-title").click();
  const card = page.locator("#notes-grid .note-card");
  await card.waitFor();
  await card.click();
  await page.locator("#note-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" again");
  await eventually(() => expect(s.sink.files().filter((f) => f.startsWith("Emoji/")).map((f) => s.sink.read(f))).toEqual([expect.stringContaining("again")]));

  await page.evaluate(() => void (location.hash = "#/new?folder=Heading"));
  await page.locator("#note-status", { hasText: /^$/ }).waitFor({ state: "attached" });
  await page.keyboard.type(`# ${"b".repeat(250)}`);
  await eventually(() => expect(s.sink.files().filter((f) => f.startsWith("Heading/"))).toHaveLength(1));
});

s.it("a long-named note that changed elsewhere still gets its conflict copy", async () => {
  const path = `Long/${"n".repeat(190)}.md`;
  await s.sink.note(path, "theirs");
  const page = await s.browser.open("#/todos");
  await page.locator("#todo-text").waitFor();
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [`sink:account-unsaved:${JSON.stringify(["e2e-user", path])}`, JSON.stringify({ base: "old", text: "mine", at: 1 })]);
  await page.reload();
  await eventually(() => expect(s.sink.files().filter((f) => f.startsWith("Long/")).map((f) => s.sink.read(f)).sort()).toEqual(["mine", "theirs"]));
});

for (const id of ["classic", "keep", "split", "tabs"]) {
  s.it(`${id}: Escape gives focus back to the note's card`, async () => {
    await layout(id);
    for (let i = 0; i < 40; i++) if (id === "classic") await s.sink.note(`Focus/Note ${i}.md`, `# Note ${i}\n\nSome words`);
    const page = await s.browser.open("#/notes/Focus");
    const card = page.locator('.note-card[data-path="Focus/Note 5.md"]');
    await card.focus();
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await page.locator("#note-status", { hasText: /Saved|Edited/ }).waitFor();
    await page.locator("#note-editor .cm-content").click();
    await page.keyboard.press("Escape");
    await page.locator("#note-screen").waitFor({ state: "hidden" });
    await eventually(async () => expect(await focusedCard(page)).toBe("Focus/Note 5.md"));
    await page.waitForTimeout(800);
    expect(await focusedCard(page)).toBe("Focus/Note 5.md");
    await layout("classic");
  });
}

s.it("a change elsewhere redraws the cards without moving the page or taking focus", async () => {
  const page = await s.browser.open("#/notes/Focus");
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.locator('.note-card[data-path="Focus/Note 2.md"]').focus();
  await page.waitForTimeout(400);
  const scroll = () => page.evaluate(() => document.getElementById("main")!.scrollTop + scrollY);
  const before = await scroll();
  expect(before).toBeGreaterThan(200);
  await s.sink.note("Focus/Another.md", "# Another");
  await page.locator('.note-card[data-path="Focus/Another.md"]').waitFor({ state: "attached" });
  await page.waitForTimeout(300);
  expect(await focusedCard(page)).toBe("Focus/Note 2.md");
  expect(await scroll()).toBe(before);
});

s.it("Tabs forgets a trashed note's tab, the last note's too", async () => {
  await layout("tabs");
  const { notes } = (await s.sink.api("/notes")) as { notes: { path: string }[] };
  for (const { path } of notes) await s.sink.api(`/notes/file?path=${encodeURIComponent(path)}`, { method: "DELETE" });
  await s.sink.note("Bin.md", "# Bin");
  const page = await s.browser.open("#/n/Bin.md");
  await page.locator('[data-tab="Bin.md"]').waitFor();
  await page.locator("#note-status", { hasText: /Saved|Edited/ }).waitFor();
  await page.evaluate(() => document.getElementById("note-delete")!.click());
  await page.locator('[data-tab="Bin.md"]').waitFor({ state: "detached" });
  await eventually(async () => expect(await page.evaluate(() => localStorage.getItem("sink:tabs"))).toBe("[]"));
  await layout("classic");
});
