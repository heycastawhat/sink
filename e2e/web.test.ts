import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** The phone's editor page: the editor on its own, its text read straight back. */
async function editor(text: string, load: Record<string, unknown> = {}) {
  const page = await s.browser.page(await s.browser.profile());
  await page.addInitScript(() => {
    (window as any).opened = [];
    (window as any).SinkBridge = new Proxy({}, { get: (_t, k) => (k === "openLink" ? (x: string) => (window as any).opened.push(x) : () => {}) });
  });
  await page.goto(`${s.sink.url}/editor.html`);
  await page.waitForFunction(() => !!(window as any).sink?.load);
  await page.evaluate((opts) => (window as any).sink.load(opts), { text, path: "A.md", links: [], plugins: [], ...load });
  await page.locator(".cm-content").waitFor();
  return page;
}
const text = (page: Page) => page.evaluate(() => (window as any).sink.getText() as string);
const atEnd = (page: Page) => page.evaluate(() => (window as any).sink.focus());
async function paste(page: Page, clip: string) {
  await page.evaluate((t) => navigator.clipboard.writeText(t), clip);
  await page.keyboard.press("Control+v");
}
const TABLE = "| a | b |\n| --- | --- |\n| c | d |";

s.it("a row typed under a table joins it, and text after it doesn't", async () => {
  for (const end of ["", "\n"]) {
    const page = await editor(TABLE + end);
    await atEnd(page);
    await page.keyboard.type("| 1 | 2 |");
    expect(await text(page)).toBe(`${TABLE}\n| 1 | 2 |`);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("after");
    expect(await text(page)).toMatch(/\| 1 +\| 2 +\|\n\nafter$/);
  }
  // A pipe taken back again, then words.
  const back = await editor(`${TABLE}\n`);
  await atEnd(back);
  await back.keyboard.type("|");
  await back.keyboard.press("Backspace");
  await back.keyboard.type("hello");
  expect(await text(back)).toBe(`${TABLE}\n\nhello`);
  // Text right below doesn't become a row too.
  const page = await editor(`${TABLE}\n\nend`);
  await atEnd(page);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("| 1 | 2 |");
  expect(await text(page)).toBe(`${TABLE}\n| 1 | 2 |\n\nend`);
});

s.it("plain text pasted under a table stays out of it, and pasted rows go in", async () => {
  const H = "| x | y |\n| --- | --- |\n| 1 | 2 |";
  for (const [clip, want] of [
    ["hello", `${TABLE}\n\nhello`],
    ["\nhello", `${TABLE}\n\nhello`],
    ["| 1 | 2 |\n| 3 | 4 |", `${TABLE}\n| 1 | 2 |\n| 3 | 4 |`],
    [H, `${TABLE}\n\n${H}`],
  ]) {
    for (const end of ["", "\n"]) {
      const page = await editor(TABLE + end);
      await atEnd(page);
      await paste(page, clip!);
      expect(await text(page)).toBe(want!);
      await page.keyboard.press("Control+z");
      expect(await text(page)).toBe(TABLE + end);
    }
  }
  const page = await editor(`${TABLE}\n`);
  await atEnd(page);
  await paste(page, "x\ty\n1\t2");
  expect(await text(page)).toBe(`${TABLE}\n\n| x   | y   |\n| --- | --- |\n| 1   | 2   |\n`);
});
