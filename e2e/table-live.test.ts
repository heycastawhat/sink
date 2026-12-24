import { expect } from "bun:test";
import { eventually, suite } from "./harness";

const s = suite();
const TABLE = "# Stock\n\n| Item | Qty |\n| --- | --- |\n| Apples | 3 |\n| Pears | 12 |\n\nAfter\n";

async function open(path: string) {
  await s.sink.note(path, TABLE);
  const page = await s.browser.open(`#/n/${path}`);
  await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  return page;
}
/** The file changed by another device, as the open note's live room merges it in. */
async function elsewhere(path: string, from: string, to: string) {
  const { content, hash } = (await s.sink.api(`/notes/file?path=${path}`)) as { content: string; hash: string };
  await s.sink.api(`/notes/file?path=${path}`, { method: "PUT", json: { content: content.replace(from, to), base_hash: hash } });
}

s.it("a row added elsewhere above the cell being edited doesn't move the typing to another row", async () => {
  const page = await open("Row.md");
  await page.locator(".cm-table td", { hasText: "Pears" }).click();
  await page.locator(".cm-table textarea").waitFor();
  await elsewhere("Row.md", "| Apples", "| Kiwis | 9 |\n| Apples");
  await eventually(async () => expect(await page.locator(".cm-table").innerText()).toContain("Kiwis"));
  await page.keyboard.type("Green ");
  await eventually(async () => expect(s.sink.read("Row.md")).toContain("| Green Pears | 12 |"));
});

s.it("a change elsewhere in the table doesn't select the cell's text for the next key to replace", async () => {
  const page = await open("Select.md");
  await page.locator(".cm-table td", { hasText: "Apples" }).click();
  await page.keyboard.press("Tab");
  await page.keyboard.type("about 40");
  await eventually(async () => expect(s.sink.read("Select.md")).toContain("about 40"));
  await elsewhere("Select.md", "12", "13");
  await eventually(async () => expect(await page.locator(".cm-table").innerText()).toContain("13"));
  await page.keyboard.type(" boxes");
  await eventually(async () => expect(s.sink.read("Select.md")).toContain("about 40 boxes"));
});

s.it("Ctrl+Z after moving to another table cell undoes the last cell's edit", async () => {
  const page = await open("Undo.md");
  await page.locator(".cm-table td", { hasText: "Pears" }).click();
  await page.locator(".cm-table textarea").waitFor();
  await page.keyboard.type("Green ");
  await page.keyboard.press("Tab");
  await eventually(async () => expect(s.sink.read("Undo.md")).toContain("Green"));
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+z");
  await eventually(async () => expect(s.sink.read("Undo.md")).not.toContain("Green"));
});
