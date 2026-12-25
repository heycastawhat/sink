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
