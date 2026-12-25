import { expect } from "bun:test";
import { eventually, suite } from "./harness";

const s = suite();

s.it("a trashed folder of pictures can be put back or deleted from the Trash", async () => {
  await s.sink.api("/notes/attachment?path=Japan/temple.png", { method: "PUT" });
  await s.sink.api("/notes/scan", { method: "POST" });
  const page = await s.browser.open("#/trash");
  const row = page.locator('.trash-row[data-trash="Japan"]');
  const trash = async () => {
    await s.sink.api("/notes/file?path=Japan", { method: "DELETE" });
    await page.reload();
    await row.waitFor();
  };
  await trash();
  expect(await row.innerText()).toContain("1 file");
  await row.locator("[data-restore]").click();
  await eventually(async () => expect(await row.count()).toBe(0));
  await trash();
  await row.locator("[data-forever]").click();
  await page.locator("dialog [data-ok]").click();
  await eventually(async () => expect(await row.count()).toBe(0));
});

s.it("renaming a note to a name links can't hold says why and leaves it alone", async () => {
  await s.sink.note("Plan.md", "# Plan\n\nx\n");
  const page = await s.browser.open("#/n/Plan.md");
  await page.locator(".cm-content").first().waitFor();
  await page.evaluate(() => (document.querySelector("#note-rename") as HTMLElement).click());
  await page.locator("dialog input").fill("C# plan");
  await page.keyboard.press("Enter");
  await page.getByText("contain # ^ [ ]").first().waitFor();
  expect(await page.evaluate(() => location.hash)).toBe("#/n/Plan.md");
});
