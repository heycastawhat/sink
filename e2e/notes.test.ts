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
