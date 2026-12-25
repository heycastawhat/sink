import { expect } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { eventually, suite } from "./harness";

const s = suite();
type Page = import("playwright-core").Page;

const COUNT = 700;
const name = (i: number) => `Card ${String(i).padStart(3, "0")}`;
const card = (page: Page, path: string) => page.locator(`.note-card[data-path="${path}"]`);
const paths = (page: Page, grid = "#notes-grid") => page.locator(`${grid} .note-card`).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path!));
const focused = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.path);
/** Scrolls the grid itself (its scroller differs between layouts), to the end of what's drawn. */
const toEnd = (page: Page) =>
  page.evaluate(() => [document.scrollingElement!, document.getElementById("main")!].forEach((el) => (el.scrollTop = el.scrollHeight)));

let made: Promise<unknown> | undefined;
/** 700 notes in Many/, newest first by number, the first three pinned. */
const many = () =>
  (made ??= (async () => {
    const at = Date.now() / 1000 - 90_000;
    for (let i = 0; i < COUNT; i++) {
      const file = join(s.sink.notesDir, `Many/${name(i)}.md`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${i < 3 ? "---\npinned: true\n---\n" : ""}# ${name(i)}\n\n${"some words here ".repeat(1 + (i % 9))}\n`);
      utimesSync(file, at - i * 60, at - i * 60);
    }
    await s.sink.api("/notes/scan", { method: "POST" });
  })());
const open = async (layout = "classic", hash = "#/notes/Many") => {
  await many();
  await s.sink.api("/prefs", { method: "PATCH", json: { layout, layoutChosen: true } });
  const page = await s.browser.open(hash);
  await page.locator(".note-card").first().waitFor();
  return page;
};

for (const layout of ["classic", "keep", "split", "tabs"]) {
  s.it(`${layout}: a big grid draws a part, and the rest in order as you scroll`, async () => {
    const page = await open(layout);
    await eventually(async () => expect((await paths(page)).length).toBeGreaterThan(200));
    await Bun.sleep(500);
    expect((await paths(page)).length).toBeLessThan(400);
    await eventually(async () => {
      await toEnd(page);
      expect((await paths(page)).length).toBe(COUNT - 3);
    }, 25_000);
    expect(await paths(page)).toEqual(Array.from({ length: COUNT - 3 }, (_, i) => `Many/${name(i + 3)}.md`));
    expect(await paths(page, "#notes-pinned")).toEqual([0, 1, 2].map((i) => `Many/${name(i)}.md`));
    // Every card has its own place: none overlaps the one below it.
    const overlaps = await page.locator("#notes-grid .note-card").evaluateAll((els) => {
      const columns = new Map<number, number>();
      return els.filter((el) => {
        const r = el.getBoundingClientRect();
        const over = r.top < (columns.get(r.left) ?? -Infinity);
        columns.set(r.left, r.bottom);
        return over;
      }).length;
    });
    expect(overlaps).toBe(0);
  }, 60_000);
}

s.it("a change redraws only the card it's about, and keeps the place and the focus", async () => {
  const page = await open();
  await eventually(async () => {
    await toEnd(page);
    expect((await paths(page)).length).toBeGreaterThan(400);
  });
  await card(page, `Many/${name(350)}.md`).focus();
  await page.locator(".note-card").evaluateAll((els) => els.forEach((el) => ((el as any).same = true)));
  const before = await page.evaluate(() => document.getElementById("main")!.scrollTop + scrollY);
  expect(before).toBeGreaterThan(1000);
  await s.sink.note("Many/Added.md", "# Added\n");
  await card(page, "Many/Added.md").waitFor();
  await Bun.sleep(300);
  expect(await page.evaluate(() => [...document.querySelectorAll(".note-card")].filter((el) => !(el as any).same).map((el) => (el as HTMLElement).dataset.path))).toEqual(["Many/Added.md"]);
  expect(await focused(page)).toBe(`Many/${name(350)}.md`);
  expect(Math.abs((await page.evaluate(() => document.getElementById("main")!.scrollTop + scrollY)) - before)).toBeLessThan(300);
  // Changed itself, the focused card is drawn again and still has the focus.
  await s.sink.api(`/notes/meta?path=${encodeURIComponent(`Many/${name(350)}.md`)}`, { method: "PATCH", json: { color: "green" } });
  await page.locator(`.note-card.c-green[data-path="Many/${name(350)}.md"]`).waitFor();
  expect(await focused(page)).toBe(`Many/${name(350)}.md`);
  await s.sink.api("/notes/file?path=Many%2FAdded.md", { method: "DELETE" });
  await card(page, "Many/Added.md").waitFor({ state: "detached" });
});

s.it("closing a note whose card isn't drawn yet draws up to it and focuses it", async () => {
  const page = await open();
  await Bun.sleep(500);
  const path = `Many/${name(650)}.md`;
  expect(await card(page, path).count()).toBe(0);
  await page.evaluate((p) => (location.hash = `#/n/${p.split("/").map(encodeURIComponent).join("/")}`), path);
  await page.locator("#note-screen .cm-content").waitFor();
  await page.keyboard.press("Escape");
  await eventually(async () => expect(await focused(page)).toBe(path), 15_000);
  await page.keyboard.press("Enter");
  await page.locator("#note-screen .cm-content").waitFor();
}, 40_000);

for (const layout of ["keep", "split"]) {
  s.it(`${layout}: the open note's card is marked, also when it's drawn after opening`, async () => {
    const page = await open(layout);
    await card(page, `Many/${name(5)}.md`).click();
    await page.locator(`.note-card.open[data-path="Many/${name(5)}.md"]`).waitFor();
    await page.evaluate((p) => (location.hash = `#/n/${p.split("/").map(encodeURIComponent).join("/")}`), `Many/${name(450)}.md`);
    await eventually(async () => {
      await toEnd(page);
      expect(await page.locator(".note-card.open").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path))).toEqual([`Many/${name(450)}.md`]);
    });
  });
}

s.it("Todos and back finds the same cards, without them popping in again", async () => {
  const page = await open();
  await eventually(async () => expect((await paths(page)).length).toBeGreaterThan(200));
  await page.locator(".note-card").evaluateAll((els) => els.forEach((el) => ((el as any).same = true)));
  await page.evaluate(() => (location.hash = "#/todos"));
  await page.locator("#todos").waitFor();
  await page.evaluate(() => (location.hash = "#/notes/Many"));
  await page.locator(".note-card").first().waitFor();
  await Bun.sleep(300);
  expect(await page.evaluate(() => [...document.querySelectorAll(".note-card")].slice(0, 60).filter((el) => !(el as any).same || el.classList.contains("enter")).length)).toBe(0);
});

s.it("a search covers notes that aren't drawn", async () => {
  const page = await open();
  await page.locator("#search").fill(name(690));
  await eventually(async () => expect((await paths(page))[0]).toBe(`Many/${name(690)}.md`));
});

for (const layout of ["classic", "split"]) {
  s.it(`${layout}: the browser's find and print get every card`, async () => {
    const page = await open(layout);
    await eventually(async () => expect((await paths(page)).length).toBeGreaterThan(200));
    expect((await paths(page)).length).toBeLessThan(400);
    await page.keyboard.press("Control+f");
    expect((await paths(page)).length).toBe(COUNT - 3);

    const other = await open(layout);
    await eventually(async () => expect((await paths(other)).length).toBeGreaterThan(200));
    await other.pdf();
    expect((await paths(other)).length).toBe(COUNT - 3);
    // On paper nothing is cut off at the height of the window, and each card has its text.
    await other.emulateMedia({ media: "print" });
    const { page: height, cards } = await other.evaluate(() => ({
      page: document.documentElement.scrollHeight,
      cards: [...document.querySelectorAll("#notes-grid .note-card")].map((c) => c.getBoundingClientRect().height),
    }));
    expect(height).toBeGreaterThan(cards.reduce((a, b) => a + b) / 2);
    expect(Math.min(...cards)).toBeGreaterThan(50);
  });
}
