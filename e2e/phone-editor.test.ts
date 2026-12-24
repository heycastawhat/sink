import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { suite } from "./harness";

const s = suite();

/** The Android app's editor page, with its bridge stubbed out. */
async function phone(text: string) {
  const page = await s.browser.page(await s.browser.profile());
  await page.addInitScript(() => {
    (window as any).SinkBridge = new Proxy({}, { get: () => () => {} });
  });
  await page.goto(`${s.sink.url}/editor.html`);
  await page.waitForFunction(() => !!(window as any).sink?.load);
  await page.evaluate((text) => (window as any).sink.load({ text, path: "A.md", links: [], plugins: [] }), text);
  await page.locator(".cm-content").waitFor();
  return page;
}
const text = (page: Page) => page.evaluate(() => (window as any).sink.getText() as string);
const format = (page: Page, kind: string) => page.evaluate((kind) => (window as any).sink.format(kind), kind);

s.it("the phone's bar formats what's selected in a table cell, and leaves the row alone", async () => {
  const page = await phone("# T\n\n| Item | Qty |\n| --- | --- |\n| Green apples | 3 |\n\nAfter\n");
  await page.locator(".cm-table td", { hasText: "Green apples" }).click();
  await page.locator(".cm-table textarea").waitFor();
  await format(page, "bullet");
  expect(await text(page)).toContain("\n| Green apples | 3 |");
  await page.locator(".cm-table textarea").evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(6, 12));
  await format(page, "bold");
  expect(await text(page)).toContain("| Green **apples** | 3 |");
});

s.it("Italic on bold text adds to the bold instead of halving it", async () => {
  const page = await phone("One **two** three");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await format(page, "italic");
  expect(await text(page)).toBe("One ***two*** three");
});

s.it("dropping two images keeps their order", async () => {
  const page = await phone("One\n\nTwo");
  await page.locator(".cm-line", { hasText: "One" }).click();
  await page.evaluate(() => {
    const line = document.querySelector(".cm-line")!;
    const r = line.getBoundingClientRect();
    const d = new DataTransfer();
    for (const x of ["a.png", "b.png"]) d.items.add(new File(["x"], x, { type: "image/png" }));
    line.dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true, clientX: r.right - 5, clientY: r.top + 5 }));
  });
  for (const [id, n] of [[1, "a"], [2, "b"]] as const) {
    await page.waitForTimeout(300);
    await page.evaluate(([id, n]) => (window as any).sink.uploaded(id, `![[${n}.png]]`), [id, n] as const);
  }
  await page.waitForTimeout(300);
  const t = await text(page);
  expect(t).toContain("b.png");
  expect(t.indexOf("a.png")).toBeLessThan(t.indexOf("b.png"));
});
