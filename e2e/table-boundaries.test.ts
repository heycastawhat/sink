import { expect, test } from "bun:test";
import { inlineHtml, tableCells } from "../web/src/util.js";
import { tableFromTsv } from "../web/src/table-edit.js";
import { eventually, suite } from "./harness";

test("a pair of backslashes leaves a table delimiter intact", () => {
  expect(tableCells(String.raw`|a\\|b\|c|`).map(inlineHtml)).toEqual(["a\\", "b|c"]);
});

test("spreadsheet paste preserves literal backslashes next to pipes and accepts CR rows", () => {
  const table = tableFromTsv("Label\tCount\rleft\\|right\t2\r")!;
  expect(tableCells(table.split("\n")[2]).map(inlineHtml)).toEqual(["left\\|right", "2"]);
});

const s = suite();

async function open(path: string, text: string) {
  await s.sink.note(path, text);
  const page = await s.browser.open("#/notes");
  await page.goto(`${s.sink.url}/#/n/${path}`);
  await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  await page.locator("#note-editor .cm-content").click();
  await page.keyboard.press("Control+End");
  return page;
}

s.it("pasting a spreadsheet before text keeps the paragraph outside the table", async () => {
  const page = await open("Before.md", "# Sheet\n\nAfterwards");
  await page.keyboard.press("Home");
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "Month\tSpend\nJan\t100");
    document.querySelector("#note-editor .cm-content")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await eventually(async () => expect(s.sink.read("Before.md")).toContain("|\n\nAfterwards"));
  expect(await page.locator(".cm-table td").allInnerTexts()).toEqual(["Jan", "100"]);
});

s.it("Enter in a table starting with a list marker leaves the list intact", async () => {
  const list = "- | A | B |\n  | --- | --- |\n  | 1 | 2 |";
  const page = await open("List.md", "# List\n\n" + list);
  expect(await page.locator(".cm-table-tools").count()).toBe(0);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next");
  await eventually(async () => expect(s.sink.read("List.md")).toContain("Next"));
  expect(s.sink.read("List.md")).toContain(list);
});
