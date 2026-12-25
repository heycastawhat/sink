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

s.it("an address with half a bracket pasted over text still makes a whole link", async () => {
  for (const [url, want] of [
    ["https://x.nz/a)b", "[word](https://x.nz/a%29b)"],
    ["https://x.nz/a(b", "[word](https://x.nz/a%28b)"],
    ["https://x.nz/a_(b)", "[word](https://x.nz/a_(b))"],
  ]) {
    const page = await editor("word");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+a");
    await paste(page, url!);
    expect(await text(page)).toBe(want!);
  }
});

s.it("one Enter on an empty item leaves the list", async () => {
  for (const [list, want] of [["- one", "- one\n"], ["1. one", "1. one\n"], ["- [ ] one", "- [ ] one\n"], ["- one\n\t- two", "- one\n\t- two\n- "]]) {
    const page = await editor(list!);
    await atEnd(page);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    expect(await text(page)).toBe(want!);
  }
  const page = await editor("- one\n- two");
  await atEnd(page);
  await page.keyboard.press("Enter");
  await page.keyboard.type("three");
  expect(await text(page)).toBe("- one\n- two\n- three");
});

s.it("brackets that aren't a link aren't coloured as one", async () => {
  const page = await editor("plain list[0] and [real][r] and [web](https://x.nz)\n\n[r]: https://y.nz\n\nend");
  await atEnd(page);
  const colour = (t: string) =>
    page.evaluate((t) => {
      const w = document.createTreeWalker(document.querySelector(".cm-content")!, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) if (w.currentNode.textContent!.includes(t)) return getComputedStyle(w.currentNode.parentElement!).color;
    }, t);
  const body = await colour("plain");
  expect(await colour("0")).toBe(body);
  expect(await colour("real")).not.toBe(body);
  expect(await colour("web")).not.toBe(body);
  // On the caret's line too.
  await page.locator(".cm-line").first().click();
  expect(await colour("0")).toBe(body);
  expect(await colour("real")).not.toBe(body);
});

s.it("a relative markdown link opens the note it points at", async () => {
  await s.sink.note("Other.md", "# Top other");
  await s.sink.note("Links/Other.md", "# Near other");
  await s.sink.note("Links/Deep/My note.md", "# Mine");
  await s.sink.note("Links/From.md", "# From\n\n[near](Other.md)\n\n[up](../Other.md)\n\n[deep](<Deep/My note.md>)\n\n[enc](Deep/My%20note.md#Part)\n\n[file](data.csv)\n\nend");
  for (const [name, path] of [["near", "Links/Other"], ["up", "Other"], ["deep", "Links/Deep/My%20note"], ["enc", "Links/Deep/My%20note"]]) {
    const page = await s.browser.open("#/n/Links/From.md");
    await page.locator("#note-editor .cm-link-text", { hasText: name }).click();
    await eventually(async () => expect(await page.evaluate(() => location.hash)).toContain(`#/n/${path}`));
  }
  const files = s.sink.files();
  const page = await s.browser.open("#/n/Links/From.md");
  await page.locator("#note-editor .cm-link-text", { hasText: "file" }).click();
  await page.waitForTimeout(500);
  expect(s.sink.files()).toEqual(files);
});

s.it("a relative markdown link in the phone's editor opens its note, or the heading", async () => {
  const links = [{ label: "Other", detail: "" }, { label: "Other", detail: "Links" }];
  const page = await editor("[near](Other.md)\n\n[gone](sub/Gone.md)\n\n[web](https://x.nz)\n\n[pdf](a.pdf)\n\n[part](#Part)\n\n## Part\n\nend", { path: "Links/A.md", links });
  for (const name of ["near", "gone", "web", "pdf", "part"]) {
    await page.locator(".cm-link-text", { hasText: name }).click();
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  }
  expect(await page.evaluate(() => (window as any).opened)).toEqual(["Links/Other.md", "sub/Gone.md", "https://x.nz"]);
});

s.it("public pages follow relative links, and names with either kind of accent", async () => {
  await s.sink.api("/publish", { method: "PUT", json: { handle: "web-e2e" } });
  const fm = "---\npublish: true\n---\n";
  await s.sink.note("Pub/Café.md".normalize("NFD"), `${fm}# Coffee`);
  await s.sink.note("Pub/Next.md", `${fm}# Next`);
  await s.sink.note("Pub/Start.md", `${fm}# Start\n\n[[${"Café".normalize("NFC")}]]\n\n[next](./Next.md)`);
  const url = `${s.sink.url}/public/web-e2e/Pub/Start`;
  const page = await s.browser.page(await s.browser.profile(false));
  await page.goto(url);
  await page.locator(".cm-link-text", { hasText: "next" }).click();
  await page.waitForURL("**/Pub/Next");
  await page.goto(url);
  await page.locator(".cm-wikilink").click();
  await page.waitForURL("**/Pub/Caf*");
});

s.it("images with spaces in their address load in the app, on share links and on public pages", async () => {
  for (const path of ["Pics/img/my photo.png", "attachments/top photo.png"]) await s.sink.api(`/notes/attachment?path=${encodeURIComponent(path)}`, { method: "PUT", body: PNG });
  await s.sink.api("/publish", { method: "PUT", json: { handle: "web-e2e" } });
  await s.sink.note("Pics/Trip.md", '---\npublish: true\n---\n# Trip\n\n![](<img/my photo.png>)\n\n![x](<top photo.png>)\n\n![x](<./img/my photo.png> "Title")\n\nend');
  const { id } = await s.sink.api("/notes/share", { method: "POST", json: { path: "Pics/Trip.md" } });
  for (const path of ["/#/n/Pics/Trip.md", `/s/${id}`, "/public/web-e2e/Pics/Trip"]) {
    const page = await s.browser.page(await s.browser.profile(path.startsWith("/#")));
    await page.goto(s.sink.url + path);
    await eventually(async () =>
      expect(await page.locator(".cm-embed img").evaluateAll((els) => els.map((el) => (el as HTMLImageElement).naturalWidth))).toEqual([1, 1, 1]),
    );
  }
});

s.it("a search with a note open in Tabs shows its results, and Split keeps the note beside them", async () => {
  await s.sink.note("Find/Open.md", "# Open\n\nzebra here");
  await s.sink.note("Find/Match.md", "# Match\n\nzebra there");
  await s.sink.note("Find/Third.md", "# Third\n\nnothing");
  try {
    for (const layout of ["tabs", "split"]) {
      await s.sink.api("/prefs", { method: "PATCH", json: { layout, layoutChosen: true } });
      const page = await s.browser.open("#/notes/Find");
      await page.locator("#notes", { hasText: "Third" }).waitFor();
      await page.evaluate(() => (location.hash = "#/n/Find/Open.md"));
      await page.locator("#note-editor .cm-content", { hasText: "zebra" }).waitFor();
      await page.locator("#top-search").click();
      await page.keyboard.type("zeb", { delay: 250 });
      await page.keyboard.type("ra", { delay: 250 });
      expect(await page.locator("#search").inputValue()).toBe("zebra");
      const notes = page.locator("#notes");
      await notes.locator(".note-card", { hasText: "Match" }).waitFor();
      await eventually(async () => expect(await notes.locator(".note-card", { hasText: "Third" }).count()).toBe(0));
      if (layout === "tabs") {
        await page.locator("#note-screen").waitFor({ state: "hidden" });
        // The note's tab is still there, and the words are lit up in it.
        await page.locator('[data-tab="Find/Open.md"]').click();
      }
      await page.locator("#note-editor .cm-search-hit", { hasText: "zebra" }).waitFor();
    }
  } finally {
    await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
  }
});

s.it("a used invite link still offers the ways to sign in", async () => {
  const page = await s.browser.page(await s.browser.profile(false));
  await page.route("**/api/auth/info", (route) => route.fulfill({ json: { provider: "Acme", passkeys: true } }));
  await page.goto(`${s.sink.url}/?invite=gone`);
  await page.locator("#login-error", { hasText: "expired or was already used" }).waitFor();
  await page.locator("#login-submit").waitFor();
  await page.locator("#login-passkey").waitFor();
  expect(await page.locator("#invite-accept").isVisible()).toBe(false);
});
