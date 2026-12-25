import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { eventually, suite } from "./harness";

const s = suite();

// A 1×1 PNG: small, but a real image the server checks by its bytes and the browser decodes.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const editor = (page: Page) => page.locator("#note-editor .cm-content");

/** Opens a note and puts the caret at the end of it, ready to type. */
async function openNote(page: Page, path: string) {
  await page.goto(`${s.sink.url}/#/n/${path}`);
  await editor(page).waitFor();
  await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  await editor(page).click();
  await page.keyboard.press("Control+End");
}

s.it("typing autosaves to the note's file", async () => {
  await s.sink.note("Editor/Typing.md", "# Typing\n\nFirst line\n");
  const page = await s.browser.open("#/notes");
  await openNote(page, "Editor/Typing.md");

  await page.keyboard.type("Second line");
  await eventually(async () => expect(s.sink.read("Editor/Typing.md")).toBe("# Typing\n\nFirst line\nSecond line"));
  await eventually(async () => expect(await page.locator("#note-status").innerText()).toBe("Saved"));
});

s.it("the editor is live preview: headings and bold show formatted, with the markup hidden off the caret's line", async () => {
  await s.sink.note("Editor/Preview.md", "# Big title\n\nSome **bold** words\n\nThe caret goes here\n");
  const page = await s.browser.open("#/notes");
  await openNote(page, "Editor/Preview.md");

  expect(await page.locator(".cm-h1").count()).toBe(1);
  const bold = page.locator(".cm-line span", { hasText: /^bold$/ });
  expect(Number(await bold.evaluate((el) => getComputedStyle(el).fontWeight))).toBeGreaterThanOrEqual(600);
  // The asterisks are part of the text but hidden while the caret is on another line.
  const line = page.locator(".cm-line", { hasText: "Some" });
  expect(await line.evaluate((el) => (el as HTMLElement).innerText)).toBe("Some bold words");
  await line.click();
  await eventually(async () => expect(await line.evaluate((el) => (el as HTMLElement).innerText)).toBe("Some **bold** words"));
});

s.it("math and diagram plugins render their fenced blocks", async () => {
  const content = "# Plugins\n\n```math\nx^2 + y^2\n```\n\n```mermaid\nflowchart LR\n  Idea --> Result[$$x^2$$]\n```\n\nAfter\n";
  await s.sink.note("Editor/Plugins.md", content);
  const page = await s.browser.open("#/notes");
  await openNote(page, "Editor/Plugins.md");
  await page.locator(".cm-plugin-math .katex").waitFor();
  await page.locator(".cm-plugin-mermaid svg").waitFor();
  expect(await page.locator(".cm-plugin-mermaid svg").textContent()).toContain("Idea");
  expect(await page.locator(".cm-plugin-mermaid svg math msup").count()).toBeGreaterThan(0);
  expect(s.sink.read("Editor/Plugins.md")).toBe(content);
});

s.it("a board opens in Excalidraw and saves a new shape", async () => {
  const path = "Editor/Sketch.excalidraw.md";
  await s.sink.note(path, '# Excalidraw Data\n\n%%\n## Drawing\n```json\n{"elements":[]}\n```\n%%\n');
  const page = await s.browser.open("#/n/" + path);
  const canvas = page.locator("#note-editor .excalidraw canvas.interactive");
  await canvas.waitFor();
  await page.locator('label:has([data-testid="toolbar-rectangle"])').click();
  const bounds = (await canvas.boundingBox())!;
  await page.mouse.move(bounds.x + 350, bounds.y + 250);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 550, bounds.y + 350, { steps: 5 });
  await page.mouse.up();
  await eventually(async () => expect(s.sink.read(path)).toMatch(/"type":\s*"rectangle"/));
});

s.it("a new note starts as a draft and becomes a file once it has text", async () => {
  const page = await s.browser.open("#/new?folder=Editor%2FDrafts");
  await editor(page).waitFor();
  expect(s.sink.files().filter((f) => f.startsWith("Editor/Drafts/"))).toEqual([]);

  await page.keyboard.type("# Shopping run");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Batteries");
  // Named after its heading. (How many blank lines Enter leaves after a heading isn't what's being tested.)
  await eventually(async () => expect(s.sink.read("Editor/Drafts/Shopping run.md")).toMatch(/^# Shopping run\n+Batteries$/));
  expect(s.sink.files().filter((f) => f.startsWith("Editor/Drafts/"))).toEqual(["Editor/Drafts/Shopping run.md"]);
});

s.it("typing a todo makes a checkbox, and ticking it writes [x] to the file", async () => {
  await s.sink.note("Editor/Tasks.md", "# Tasks\n\n");
  const page = await s.browser.open("#/notes");
  await openNote(page, "Editor/Tasks.md");

  await page.keyboard.type("- [ ] buy milk");
  await page.keyboard.press("Enter");
  await page.keyboard.type("water the plants");
  // Enter on a todo continues the list with a new box.
  await eventually(async () => expect(await page.locator(".cm-task").count()).toBe(2));
  await eventually(async () => expect(s.sink.read("Editor/Tasks.md")).toBe("# Tasks\n\n- [ ] buy milk\n- [ ] water the plants"));

  await page.locator(".cm-task").first().click();
  await eventually(async () => expect(s.sink.read("Editor/Tasks.md")).toBe("# Tasks\n\n- [x] buy milk\n- [ ] water the plants"));
  expect(await page.locator(".cm-task-done").count()).toBe(1);
  expect(await page.locator(".cm-task").first().isChecked()).toBe(true);
});

s.it("pasting an image file uploads it to attachments/ and embeds it in the note", async () => {
  await s.sink.note("Editor/Images.md", "# Images\n\nA photo:\n");
  const page = await s.browser.open("#/notes");
  await openNote(page, "Editor/Images.md");

  // The same event a browser fires for Ctrl+V with an image on the clipboard (a screenshot, a copied picture).
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
    document.querySelector("#note-editor .cm-content")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);

  await eventually(async () => expect(s.sink.files().filter((f) => f.startsWith("attachments/"))).toHaveLength(1));
  const [attachment] = s.sink.files().filter((f) => f.startsWith("attachments/"));
  const name = attachment!.split("/").pop()!;
  expect(name.endsWith(".png")).toBe(true);
  const saved = await eventually(async () => {
    const text = s.sink.read("Editor/Images.md")!;
    expect(text).toContain(`![[${name}]]`);
    return text;
  });
  expect(saved.startsWith("# Images\n\nA photo:\n")).toBe(true);

  // Drawn as a picture (not left as `![[…]]` text), and the server serves back what was pasted.
  await eventually(async () => expect(await page.locator(".cm-embed img").count()).toBe(1));
  await eventually(async () => expect(await page.locator(".cm-embed img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1));
  expect((await s.sink.api(`/notes/attachment?name=${encodeURIComponent(name)}`)).length).toBeGreaterThan(0);
});

s.it("a picture inside a link opens the link", async () => {
  await s.sink.note("Editor/Badge.md", "# Badge\n\n[![badge](/logo-192.png)](https://example.invalid/b)\n\nend\n");
  const page = await s.browser.open("#/n/Editor/Badge.md");
  await page.evaluate(() => {
    (window as any).opened = [];
    window.open = (url) => ((window as any).opened.push(String(url)), null);
  });
  await page.locator("#note-editor .cm-embed").dispatchEvent("mousedown");
  expect(await page.evaluate(() => (window as any).opened)).toEqual(["https://example.invalid/b"]);
});

s.it("an address opens whole when a word of it is lit up by the search", async () => {
  await s.sink.note("Editor/Address.md", "# Address\n\nGo to https://example.invalid/zebra/page now\n");
  const page = await s.browser.open("#/notes");
  await page.locator("#search").fill("zebra");
  const card = page.locator(".note-card");
  await eventually(async () => expect(await card.count()).toBe(1));
  await card.click();
  await page.locator("#note-editor .cm-search-hit").first().waitFor();
  await page.evaluate(() => {
    (window as any).opened = [];
    window.open = (url) => ((window as any).opened.push(String(url)), null);
  });
  await page.locator("#note-editor .cm-url").first().click();
  expect(await page.evaluate(() => (window as any).opened)).toEqual(["https://example.invalid/zebra/page"]);
});

s.it("clicking a [text][ref] link in a note that starts with an address opens nothing else", async () => {
  await s.sink.note("Editor/Ref.md", "https://example.invalid/first\n\nsee [docs][d] here\n\n[d]: https://example.invalid/docs\n\nend\n");
  const page = await s.browser.open("#/n/Editor/Ref.md");
  await page.evaluate(() => {
    (window as any).opened = [];
    window.open = (url) => ((window as any).opened.push(String(url)), null);
  });
  await page.locator("#note-editor .cm-link-text", { hasText: "docs" }).click();
  expect(await page.evaluate(() => (window as any).opened)).toEqual([]);
});

s.it("an image still uploading when its note is left lands in the note", async () => {
  await s.sink.note("Editor/Left.md", "# Left\n\nbefore\n\nafter\n");
  for (const kind of ["open", "changed", "new"]) {
    const page = await s.browser.open(kind === "new" ? "#/notes" : "#/n/Editor/Left.md");
    // Uploads wait until the note has been left.
    await page.evaluate(() => {
      const real = window.fetch;
      const gate = new Promise<void>((resolve) => ((window as any).release = resolve));
      window.fetch = (async (input: any, init: any) => {
        if (String(input?.url ?? input).includes("/notes/attachments")) await gate;
        return real(input, init);
      }) as typeof fetch;
    });
    if (kind === "new") await page.keyboard.press("n");
    await page.locator("#note-editor .cm-content").waitFor();
    if (kind === "open") {
      await page.locator("#note-editor .cm-line", { hasText: "before" }).click();
      await page.keyboard.press("End");
    }
    await page.evaluate(
      ([b64, name]) => {
        const data = new DataTransfer();
        data.items.add(new File([Uint8Array.from(atob(b64!), (c) => c.charCodeAt(0))], name!, { type: "image/png" }));
        document.querySelector("#note-editor .cm-content")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      },
      [PNG, `left-${kind}.png`],
    );
    await page.evaluate(() => (location.hash = "#/notes"));
    await page.locator("#note-screen").waitFor({ state: "hidden" });
    if (kind === "changed") {
      const { content, hash } = await s.sink.api("/notes/file?path=Editor%2FLeft.md");
      await s.sink.api("/notes/file?path=Editor%2FLeft.md", { method: "PUT", json: { content: `${content}more\n`, base_hash: hash } });
    }
    await page.evaluate(() => (window as any).release());
    await eventually(() => {
      const all = s.sink.files().filter((f) => f.endsWith(".md")).map((f) => s.sink.read(f)!);
      if (kind === "new") expect(all).toContain("![[left-new.png]]\n");
      else if (kind === "open") expect(all).toContain("# Left\n\nbefore\n![[left-open.png]]\n\n\nafter\n");
      else expect(all).toContain("# Left\n\nbefore\n![[left-open.png]]\n\n\nafter\nmore\n\n![[left-changed.png]]\n");
    });
  }
});
