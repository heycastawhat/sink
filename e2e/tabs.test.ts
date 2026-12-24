import { expect } from "bun:test";
import { eventually, suite } from "./harness";

const s = suite();

s.it("switching tabs keeps the old editor until the next note arrives and restores selection, scroll and undo", async () => {
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "tabs", layoutChosen: true } });
  await s.sink.note("Long.md", "# Long\n\n" + Array.from({ length: 250 }, (_, i) => `Paragraph ${i}\n`).join("\n"));
  await s.sink.note("Short.md", "# Short\n\nAnother note");
  const p = await s.browser.open("#/n/Long.md");
  const tab = (path: string) => p.locator(`[data-tab="${path}.md"]`);
  const editor = p.locator("#note-editor .cm-content");
  const scroll = p.locator("#note-screen .note-scroll");
  await tab("Long").waitFor();
  await p.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  await editor.focus();
  await p.keyboard.press("Control+Home");
  await p.keyboard.press("ArrowDown");
  await p.keyboard.type("sample");
  for (let i = 0; i < 6; i++) await p.keyboard.press("Shift+ArrowLeft");
  await eventually(async () => expect(s.sink.read("Long.md")).toContain("sample"));
  await scroll.evaluate((el) => (el.scrollTop = 1800));
  const position = () => scroll.evaluate((el) => el.scrollTop);
  await p.waitForTimeout(350);
  const before = await position();
  expect(before).toBeGreaterThan(1500);
  await p.evaluate(() => (location.hash = "#/n/Short.md"));
  await tab("Short").waitFor();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await p.route("**/api/notes/file?path=Long.md", async (route) => {
    await gate;
    await route.continue();
  });
  const request = p.waitForRequest("**/api/notes/file?path=Long.md");
  await tab("Long").click();
  await request;
  expect(await editor.innerText()).toContain("Another note");
  release();
  await p.locator('[data-tab="Long.md"].on').waitFor();
  await eventually(async () => expect(await p.evaluate(() => getSelection()?.toString())).toBe("sample"));
  await p.waitForTimeout(350);
  expect(await position()).toBe(before);
  await p.keyboard.press("Control+z");
  await eventually(async () => expect(s.sink.read("Long.md")).not.toContain("sample"));
  expect(s.sink.read("Short.md")).toBe("# Short\n\nAnother note");
});

s.it("Home is the first tab and returning to a tab with reduced motion skips the transition", async () => {
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "tabs", layoutChosen: true } });
  await s.sink.note("Resume.md", "# Resume\n\nA paragraph");
  const p = await s.browser.open("#/n/Resume.md");
  const note = p.locator('[data-tab="Resume.md"]');
  await note.waitFor();
  const home = p.locator("#top-tabs > .top-tab#top-home");
  expect(await p.locator("#top-tabs .top-tab").count()).toBe(2);
  expect((await home.boundingBox())!.x).toBeLessThan((await note.boundingBox())!.x);
  await home.click();
  await p.locator("#note-screen").waitFor({ state: "hidden" });
  expect(await home.getAttribute("aria-current")).toBe("page");
  await p.emulateMedia({ reducedMotion: "reduce" });
  await note.click();
  await p.locator('[data-tab="Resume.md"].on').waitFor();
  // Not CSS transitions: reduced motion cuts those to 1ms, and one may be caught running.
  for (const id of ["#note-editor", "#tab-surface"])
    expect(await p.locator(id).evaluate((el) => el.getAnimations().filter((a) => !(a instanceof CSSTransition)).length)).toBe(0);
});
