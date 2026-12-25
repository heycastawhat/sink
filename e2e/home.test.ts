import { expect } from "bun:test";
import { eventually, suite } from "./harness";

const s = suite();

const cards = (page: import("playwright-core").Page) => page.locator(".note-card");
const paths = (page: import("playwright-core").Page) => cards(page).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.path).sort());

s.it("home shows the notes as a grid of cards with excerpts, and folders as tiles", async () => {
  await s.sink.note("Groceries.md", "# Groceries\n\nOat milk and sourdough\n");
  await s.sink.note("Trips/Lisbon.md", "# Lisbon\n\nBook the tram tour\n");
  const page = await s.browser.open("#/notes");

  await eventually(async () => expect(await paths(page)).toEqual(["Groceries.md", "Trips/Lisbon.md"]));
  const groceries = page.locator('.note-card[data-path="Groceries.md"]');
  expect(await groceries.locator(".note-title").innerText()).toBe("Groceries");
  expect(await groceries.locator(".note-body").innerText()).toContain("Oat milk and sourdough");
  // A note in a folder says where it lives, and the folder is a tile above the grid.
  expect(await page.locator('.note-card[data-path="Trips/Lisbon.md"] .note-folder').innerText()).toContain("Trips");
  expect(await page.locator(".folder-tile .folder-name").allInnerTexts()).toContain("Trips");
});

s.it("a folder tile opens the folder and shows only its notes", async () => {
  await s.sink.note("Garden/Tomatoes.md", "# Tomatoes\n\nWater daily\n");
  await s.sink.note("Garden/Herbs.md", "# Herbs\n\nBasil and mint\n");
  const page = await s.browser.open("#/notes");
  await page.locator(".folder-tile", { hasText: "Garden" }).click();

  await eventually(async () => expect(await page.evaluate(() => location.hash)).toBe("#/notes/Garden"));
  await eventually(async () => expect(await paths(page)).toEqual(["Garden/Herbs.md", "Garden/Tomatoes.md"]));
  expect(await page.locator("#view-title").innerText()).toBe("Garden");
});

s.it("searching narrows the grid to matching notes, and #tag shows exactly the tagged ones", async () => {
  await s.sink.note("Search/Pasta.md", "# Pasta\n\nBoil the zucchini noodles\n");
  await s.sink.note("Search/Bread.md", "# Bread\n\nProof the dough overnight #baking\n");
  await s.sink.note("Search/Cake.md", "# Cake\n\nBake at 180 degrees #baking\n");
  await s.sink.note("Search/Soup.md", "# Soup\n\nMentions baking only in passing\n");
  const page = await s.browser.open("#/notes/Search");
  await eventually(async () => expect(await cards(page).count()).toBe(4));

  await page.locator("#search").fill("zucchini");
  await eventually(async () => expect(await paths(page)).toEqual(["Search/Pasta.md"]));

  // "#baking" is the tag: the note that only says "baking" in its text isn't included.
  await page.locator("#search").fill("#baking");
  await eventually(async () => expect(await paths(page)).toEqual(["Search/Bread.md", "Search/Cake.md"]));

  await page.locator("#search").fill("");
  await eventually(async () => expect(await cards(page).count()).toBe(4));
});

s.it("quick capture: the Take a note box saves a card, and its title is the first line", async () => {
  const page = await s.browser.open("#/notes/Capture");
  await page.locator("#take-body").click();
  await page.locator("#take-body").fill("Renew the passport");
  // Leaving the box saves it.
  await page.locator("#view-title").click();

  await eventually(async () => expect(await paths(page)).toEqual(["Capture/Renew the passport.md"]));
  expect(s.sink.read("Capture/Renew the passport.md")).toBe("# Renew the passport\n");
});

s.it("a card opens its note, and Escape comes back to the grid", async () => {
  await s.sink.note("Open/Recipe.md", "# Recipe\n\nTwo eggs\n");
  const page = await s.browser.open("#/notes/Open");
  await page.locator('.note-card[data-path="Open/Recipe.md"]').click();

  await page.locator("#note-screen:not([hidden])").waitFor();
  await eventually(async () => expect(await page.evaluate(() => location.hash)).toBe("#/n/Open/Recipe.md"));
  await page.locator("#note-editor .cm-content").waitFor();
  expect(await page.locator("#note-editor .cm-content").innerText()).toContain("Two eggs");

  await page.keyboard.press("Escape");
  await page.locator("#note-screen").waitFor({ state: "hidden" });
});

s.it("the page loads without script errors", async () => {
  const page = await s.browser.open("#/notes");
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.reload();
  await page.locator("#notes:not([hidden])").waitFor();
  expect(errors).toEqual([]);
});

const editor = "#note-editor .cm-content";
const go = (page: import("playwright-core").Page, hash: string) => page.evaluate((h) => void (location.hash = h), hash);
/** A page whose matching requests are answered `ms` late, though the server has done them. */
async function slowPage(hash: string, method: string, url: RegExp, ms: number) {
  const context = await s.browser.profile();
  await context.route(url, async (route) => {
    if (route.request().method() !== method) return route.continue();
    const response = await route.fetch();
    await Bun.sleep(ms);
    await route.fulfill({ response }).catch(() => {});
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/${hash}`);
  return page;
}

for (const [button, said] of [["note-archive", "Archived"], ["note-delete", "Moved to trash"]] as const) {
  s.it(`${button}: opening another note before the server answers leaves that one open`, async () => {
    await s.sink.note(`${button}/A.md`, "# A\n\naaa");
    await s.sink.note(`${button}/B.md`, "# B\n\nbbb");
    const page = await slowPage(`#/n/${button}/A.md`, button === "note-delete" ? "DELETE" : "POST", /\/api\/notes\/(file|move)/, 1200);
    await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
    await page.evaluate((id) => document.getElementById(id)!.click(), button);
    await Bun.sleep(200);
    await go(page, `#/n/${button}/B.md`);
    await page.locator("m3e-snackbar", { hasText: said }).waitFor({ state: "attached" });
    await Bun.sleep(300);
    expect(await page.evaluate(() => location.hash)).toBe(`#/n/${button}/B.md`);
    expect(await page.locator(editor).innerText()).toContain("bbb");
  });
}

s.it("trashing a note and leaving before the server answers still offers Undo", async () => {
  await s.sink.note("Leave/Gone.md", "# Gone\n\nx");
  const page = await slowPage("#/n/Leave/Gone.md", "DELETE", /\/api\/notes\/file/, 1000);
  await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  await page.evaluate(() => document.getElementById("note-delete")!.click());
  await Bun.sleep(200);
  await go(page, "#/notes");
  await page.locator("m3e-snackbar", { hasText: "Moved to trash" }).getByText("Undo").click();
  await eventually(() => expect(s.sink.read("Leave/Gone.md")).toBe("# Gone\n\nx"));
});

s.it("moving the open note keeps when it was opened, for Recent", async () => {
  await s.sink.note("Opened.md", "# Opened\n\nx");
  const page = await s.browser.open("#/n/Opened.md");
  await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  await page.evaluate(() => document.getElementById("note-archive")!.click());
  await page.locator("m3e-snackbar", { hasText: "Archived" }).waitFor({ state: "attached" });
  expect(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("sink:opened")!)))).toEqual(["Archive/Opened.md"]);
});

s.it("a note opened while the last one is still saving on its way out shows", async () => {
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "split" } });
  await s.sink.note("Swap/A.md", "# A\n\naaa");
  await s.sink.note("Swap/B.md", "# B\n\nbbb");
  const context = await s.browser.profile();
  let lag = 0;
  await context.routeWebSocket(/\/api\//, (ws) => {
    ws.connectToServer().onMessage(async (m) => {
      await Bun.sleep(lag);
      ws.send(m);
    });
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/notes/Swap`);
  // The other note, then the same one again.
  for (const [next, text] of [["Swap/B.md", "bbb"], ["Swap/A.md", "aaa"]] as const) {
    lag = 0;
    await go(page, "#/n/Swap/A.md");
    await page.locator(editor, { hasText: "aaa" }).waitFor();
    await page.locator("#note-status", { hasText: "Saved" }).waitFor();
    lag = 500;
    await page.locator(editor).click();
    await page.keyboard.type("typed ");
    await go(page, "#/notes/Swap");
    await Bun.sleep(100);
    await go(page, `#/n/${next}`);
    await Bun.sleep(2500);
    expect(await page.locator("#note-screen").isVisible()).toBe(true);
    expect(await page.locator(editor).innerText()).toContain(text);
  }
  expect(s.sink.read("Swap/A.md")!.split("typed")).toHaveLength(3);
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
});

s.it("a note archived from search results comes back to them with Undo", async () => {
  await s.sink.note("Found/One.md", "# One\n\nxylophone");
  await s.sink.note("Found/Two.md", "# Two\n\nxylophone");
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "keep" } });
  const page = await s.browser.open("#/notes");
  await page.locator("#search").fill("xylophone");
  await eventually(async () => expect(await paths(page)).toEqual(["Found/One.md", "Found/Two.md"]));
  await page.locator('.note-card[data-path="Found/One.md"]').hover();
  await page.locator('.card-acts [data-card-act="archive"]').click();
  await eventually(async () => expect(await paths(page)).toEqual(["Archive/One.md", "Found/Two.md"]));
  await page.locator("m3e-snackbar", { hasText: "Archived" }).getByText("Undo").click();
  await eventually(async () => expect(await paths(page)).toEqual(["Found/One.md", "Found/Two.md"]));
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
});

s.it("a slow refresh of the list doesn't take away a note that's in a later one", async () => {
  const context = await s.browser.profile();
  let slow = false;
  await context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() !== "GET" || !slow) return route.continue();
    slow = false;
    const response = await route.fetch();
    await Bun.sleep(2000);
    await route.fulfill({ response });
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/settings`);
  await page.locator("#sync-status", { hasText: "Synced" }).waitFor();
  slow = true;
  await page.locator("#sync-retry").click();
  await eventually(() => expect(slow).toBe(false));
  await go(page, "#/notes/Late");
  await s.sink.note("Late/New.md", "# New\n\nx");
  await page.locator('.note-card[data-path="Late/New.md"]').waitFor();
  await Bun.sleep(2300);
  expect(await paths(page)).toEqual(["Late/New.md"]);
});

s.it("links to a heading, a board, a PDF or a note not listed yet open it, and make no new note", async () => {
  await s.sink.note("Links/Target.md", "# Target\n\nx");
  await s.sink.note("Links/Draw.excalidraw.md", "---\nexcalidraw-plugin: parsed\n---\n## Drawing\n```json\n{\"elements\":[]}\n```\n");
  const pdfForm = new FormData();
  pdfForm.set("file", new File(["%PDF-1.4"], "Manual.pdf"));
  pdfForm.set("folder", "Links");
  await s.sink.api("/notes/attachments", { method: "POST", body: pdfForm });
  await s.sink.note("Links/From.md", "# From\n\n[[#Later on]]\n\n[[Draw.excalidraw]]\n\n[[Manual.pdf]]\n\n[[Target]]\n\n## Later on\n\nend");
  const context = await s.browser.profile();
  let listed = true;
  await context.route(/\/api\/notes$/, async (route) => {
    if (!listed) await Bun.sleep(1500);
    await route.continue();
  });
  const page = await s.browser.page(context);
  const follow = async (text: string) => {
    await page.goto("about:blank");
    await page.goto(`${s.sink.url}/#/n/Links/From.md`);
    await page.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
    if (listed) await page.locator("#sync-status", { hasText: "Synced" }).waitFor({ state: "attached" });
    await page.locator(".cm-wikilink", { hasText: text }).click();
  };
  const hash = () => page.evaluate(() => location.hash);
  const before = s.sink.files();

  await follow("Later on");
  // The caret is on that line now, so its markup shows.
  await page.locator(".cm-line", { hasText: /^## Later on$/ }).waitFor();
  await follow("Draw");
  await eventually(async () => expect(await hash()).toBe("#/n/Links/Draw.excalidraw.md"));
  const [pdf] = await Promise.all([page.waitForResponse(/\/api\/notes\/attachment/), follow("Manual")]);
  expect(pdf.status()).toBe(200);
  listed = false;
  await follow("Target");
  await eventually(async () => expect(await hash()).toBe("#/n/Links/Target.md"));
  expect(s.sink.files()).toEqual(before);
});

s.it("deleting a folder takes what was just typed in its open note, and Undo brings it all back", async () => {
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "split" } });
  await s.sink.note("Bin/Note.md", "# Note\n\nStart");
  const page = await s.browser.open("#/notes/Bin");
  await page.locator(".note-card").click();
  await page.locator("#note-status", { hasText: "Saved" }).waitFor();
  await page.locator(editor).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" and more");
  await page.locator('[data-folder-act="delete"]').click();
  await page.locator("m3e-snackbar", { hasText: "Moved" }).getByText("Undo").click();
  await eventually(() => expect(s.sink.read("Bin/Note.md")).toBe("# Note\n\nStart and more"));
  expect(s.sink.files().filter((f) => f.startsWith("Bin/"))).toEqual(["Bin/Note.md"]);
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "classic" } });
});

s.it("Back and Forward while a new note is saving come back to that note", async () => {
  const context = await s.browser.profile();
  await context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() === "POST") await Bun.sleep(500);
    await route.continue();
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/notes/Forward`);
  await page.locator("#take-body").waitFor();
  await page.keyboard.press("n");
  await page.locator(editor).waitFor();
  await page.keyboard.type("# First words");
  await page.goBack();
  await page.goForward();
  await eventually(async () => expect(await page.evaluate(() => location.hash)).toBe("#/n/Forward/First%20words.md"));
  await page.locator(editor, { hasText: "First words" }).waitFor();
  await page.keyboard.type(" and more");
  await eventually(() => expect(s.sink.read("Forward/First words.md")).toBe("# First words and more"));
});

s.it("deleting a new note while its first save is on the way deletes it", async () => {
  const context = await s.browser.profile();
  let posted = false;
  await context.route(/\/api\/notes$/, async (route) => {
    if (route.request().method() === "POST") {
      posted = true;
      await Bun.sleep(700);
    }
    await route.continue();
  });
  const page = await s.browser.page(context);
  await page.goto(`${s.sink.url}/#/new?folder=Oops`);
  await page.locator(editor).waitFor();
  await page.keyboard.type("# Oops");
  await eventually(() => expect(posted).toBe(true));
  await page.evaluate(() => document.getElementById("note-delete")!.click());
  await page.locator("#note-screen").waitFor({ state: "hidden" });
  await Bun.sleep(1200);
  expect(s.sink.files().filter((f) => f.startsWith("Oops/"))).toEqual([]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes("Oops")))).toEqual([]);
});
