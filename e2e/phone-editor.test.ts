import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();

/** The Android app's editor page, with its bridge stubbed out. */
async function phone(text: string, load: Record<string, unknown> = {}) {
  const page = await s.browser.page(await s.browser.profile());
  await page.addInitScript(() => {
    (window as any).SinkBridge = new Proxy({}, { get: () => () => {} });
  });
  await page.goto(`${s.sink.url}/editor.html`);
  await page.waitForFunction(() => !!(window as any).sink?.load);
  await page.evaluate((opts) => (window as any).sink.load(opts), { text, path: "A.md", links: [], plugins: [], ...load });
  await page.locator(load.board ? ".excalidraw canvas.interactive" : ".cm-content").waitFor();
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

const TABLE = "| a | b |\n| --- | --- |\n| c | d |";
const shown = (page: Page) => page.locator(".cm-content").evaluate((el) => (el as HTMLElement).innerText);
/** The caret at the end of the text, or on a line of it. */
async function caret(page: Page, line?: string) {
  if (line === undefined) await page.evaluate(() => (window as any).sink.focus());
  else {
    await page.locator(".cm-line", { hasText: line }).click();
    await page.keyboard.press("End");
  }
}

s.it("typing under a table at the end of a note is kept, in a paragraph of its own", async () => {
  for (const end of ["", "\n"]) {
    const page = await phone(TABLE + end);
    await caret(page);
    await page.keyboard.type("hello");
    expect(await text(page)).toBe(`${TABLE}\n\nhello`);
  }
});

s.it("a word composed under a table (an input method, a phone's keyboard) stays whole", async () => {
  const page = await phone(`${TABLE}\n\nend`);
  await page.locator(".cm-table td", { hasText: "d" }).click();
  await page.locator(".cm-table textarea").waitFor();
  await page.keyboard.press("Escape");
  const cdp = await page.context().newCDPSession(page);
  for (const text of ["n", "ni", "nih"]) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await cdp.send("Input.insertText", { text: "你好" });
  await eventually(async () => expect(await text(page)).toBe(`${TABLE}\n\n你好\nend`));
});

s.it("a new note's title composed with an input method isn't doubled, and gets its heading", async () => {
  for (const [parts, done] of [[["n", "ni", "nih"], "你好"], [["H", "He"], "Hello"], [["1"], "1"]] as const) {
    const page = await phone("");
    await page.locator(".cm-content").click();
    const cdp = await page.context().newCDPSession(page);
    for (const text of parts) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
    await cdp.send("Input.insertText", { text: done });
    await eventually(async () => expect(await text(page)).toBe(done === "1" ? "1" : `# ${done}`));
  }
});

s.it("a table's --- line can be typed by hand", async () => {
  for (const [header, rule] of [["a | b", "--- | ---"], ["| a | b |", "| --- | --- |"]] as const) {
    const page = await phone(`# T\n\n${header}\n`);
    await caret(page);
    await page.keyboard.type(rule);
    expect(await text(page)).toBe(`# T\n\n${header}\n${rule}`);
  }
});

s.it("leaving a table with Enter and typing on doesn't break the text up", async () => {
  const page = await phone("# T\n\n");
  await caret(page);
  await page.keyboard.type("| a | b |");
  await page.keyboard.press("Enter");
  await page.locator(".cm-table-source").first().waitFor();
  await page.keyboard.type("x");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("hello");
  expect(await text(page)).toBe("# T\n\n| a   | b   |\n| --- | --- |\n| x   |     |\n\nhello");
});

s.it("an image added from a table cell, or right under a table, leaves the table whole", async () => {
  const page = await phone(`${TABLE}\n\nend`);
  await page.locator(".cm-table td", { hasText: "c" }).click();
  await page.locator(".cm-table textarea").waitFor();
  await page.evaluate(() => (window as any).sink.insert("![[x.png]]"));
  expect(await text(page)).toBe("| a | b |\n| --- | --- |\n|![[x.png]] c | d |\n\nend");

  const under = await phone(`${TABLE}\n`);
  await caret(under);
  await under.evaluate(() => (window as any).sink.insert("![[x.png]]"));
  expect(await text(under)).toBe(`${TABLE}\n\n![[x.png]]\n`);
});

s.it("the bar's list and heading buttons on an empty line leave the caret after the marker", async () => {
  for (const [kind, marker] of [["task", "- [ ] "], ["bullet", "- "], ["h1", "# "], ["quote", "> "]] as const) {
    const page = await phone("Top\n\n");
    await caret(page);
    await format(page, kind);
    await page.keyboard.type("milk");
    expect(await text(page)).toBe(`Top\n\n${marker}milk`);
  }
});

s.it("brackets, equals signs and arrows in ordinary text show as they were typed", async () => {
  const page = await phone("m[i][j] == arr[0] and a == b, 🔼 up, see [docs][d] and ==this==\n\n- [ ] ship 🔼\n\n[d]: https://example.com\n\nend");
  const all = await shown(page);
  expect(all).toContain("m[i][j] == arr[0] and a == b, 🔼 up, see docs and this");
  expect(all).toContain("ship Medium");
});

s.it("a link's text shows its formatting, or its picture", async () => {
  const page = await phone("[**bold** `code`](https://example.com)\n\n[![badge](https://example.com/a.png)](https://example.com/b)\n\nend");
  expect((await shown(page)).split("\n")[0]).toBe("bold code");
  expect(await shown(page)).not.toContain("badge");
  expect(await page.locator('.cm-embed[data-href="https://example.com/b"] img').count()).toBe(1);
});

s.it("the caret steps over a checkbox instead of into it", async () => {
  const page = await phone("Top\n- [ ] milk");
  await caret(page);
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("Z");
  expect(await text(page)).toBe("Top\n- Z[ ] milk");
});

s.it("Enter in a code block is a new line, not a /command or a link", async () => {
  const page = await phone("```sh\nrun\n```\n\nend", { links: [{ label: "Label" }] });
  await caret(page, "run");
  await page.keyboard.type(" /ta");
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  await page.keyboard.type("[[ La");
  await page.waitForTimeout(300);
  await page.keyboard.press("Enter");
  expect(await text(page)).toBe("```sh\nrun /ta\n[[ La\n]]\n```\n\nend");
});

s.it("choosing another note inside an existing link keeps the link's alias", async () => {
  const page = await phone("[[Lab Name#Part|alias]]", { links: [{ label: "Label" }] });
  await caret(page);
  // The link's markup shows once the caret is on its line.
  await eventually(async () => expect(await shown(page)).toContain("[[Lab"));
  await page.keyboard.press("Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.type("b");
  await page.locator(".cm-tooltip-autocomplete li").first().waitFor();
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  expect(await text(page)).toBe("[[Label#Part|alias]]");
});

s.it("a dropped image still lands when the note is edited while it uploads", async () => {
  const page = await phone("One line\n\nTwo lines here");
  await page.evaluate(() => {
    const line = [...document.querySelectorAll(".cm-line")].at(-1)!;
    const r = line.getBoundingClientRect();
    const d = new DataTransfer();
    d.items.add(new File(["x"], "a.png", { type: "image/png" }));
    line.dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true, clientX: r.right - 5, clientY: r.top + 5 }));
  });
  await page.waitForTimeout(200);
  await caret(page, "One line");
  await page.keyboard.press("Shift+Home");
  await page.keyboard.press("Backspace");
  await page.evaluate(() => (window as any).sink.uploaded(1, "![[a.png]]"));
  await page.waitForTimeout(200);
  expect(await text(page)).toBe("\n\nTwo lines here\n![[a.png]]\n");
});

s.it("properties show list items at the key's own indent, and keys with spaces", async () => {
  const page = await phone("---\ntags:\n- red\n- blue\ndue date: May\n---\nbody");
  expect(await page.locator(".cm-prop").allInnerTexts()).toEqual(["tags\nred\nblue", "due date\nMay"]);
});

s.it("a maths block in a list renders all its lines, and /math starts on a line of its own", async () => {
  const plugins = [{ id: "math", bundled_client: true }];
  const page = await phone("- item\n\n  ```math\n  a = 1 \\\\\n  b = 2\n  ```\n\nend", { plugins });
  await page.locator(".cm-plugin-math .katex").waitFor();
  expect(await page.locator(".cm-plugin-math annotation").textContent()).toBe("a = 1 \\\\\nb = 2");

  await caret(page);
  await page.keyboard.type(" /math");
  await page.locator(".cm-tooltip-autocomplete li").first().waitFor();
  await page.waitForTimeout(150);
  await page.keyboard.press("Enter");
  expect(await text(page)).toContain("\nend \n```math\n");
});

s.it("a mistake in a diagram shows in its block, not at the bottom of the page too", async () => {
  const page = await phone("```mermaid\nflowchart LR\n  A --> --> B\n```\n\nend", { plugins: [{ id: "diagrams", bundled_client: true }] });
  await page.locator(".cm-plugin-error").waitFor();
  expect(await page.locator("body > [id*=mermaid]").count()).toBe(0);
});

s.it("a board's new canvas colour is saved, and opening one changes nothing", async () => {
  const board = '# Excalidraw Data\n\n%%\n## Drawing\n```json\n{"elements":[],"appState":{"viewBackgroundColor":"#fffce8"}}\n```\n%%\n';
  const page = await phone(board, { board: true });
  await page.waitForTimeout(500);
  expect(await text(page)).toBe(board);
  await page.locator('[data-testid="main-menu-trigger"]').click();
  await page.locator('.dropdown-menu button[title="#f5faff"]').click();
  await page.waitForTimeout(300);
  expect(await text(page)).toContain('"viewBackgroundColor": "#f5faff"');

  await page.evaluate((t) => (window as any).sink.setText(t), board);
  await page.waitForTimeout(300);
  expect(await text(page)).toBe(board);
});

s.it("a board whose compressed drawing is damaged doesn't open as an empty one", async () => {
  const page = await s.browser.page(await s.browser.profile());
  await page.addInitScript(() => {
    (window as any).SinkBridge = new Proxy({}, { get: () => () => {} });
  });
  await page.goto(`${s.sink.url}/editor.html`);
  await page.waitForFunction(() => !!(window as any).sink?.load);
  // One character of a real drawing changed, which decompresses to nothing at all.
  const data = "N4IgpgNmC2YQYBcDOIBcBtUBLAJm8AjCADQgICeADmPgE5gDGCAhnAOZQkgAeaBAvgF1+QA=";
  const damaged = `# Excalidraw Data\n\n%%\n## Drawing\n\`\`\`compressed-json\n${data}\n\`\`\`\n%%\n`;
  const error = await page.evaluate((text) => (window as any).sink.load({ text, board: true }).then(() => null, (e: Error) => e.message), damaged);
  expect(error).toContain("damaged");
});
