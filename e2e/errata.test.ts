import { afterAll, expect } from "bun:test";
import { eventually, suite } from "./harness";

// Just enough of an Errata server: who the code belongs to, a note, and its files.
const got: { notes: any[]; files: string[] } = { notes: [], files: [] };
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "*" };
const errata = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (path === "/api/v1/me")
      return Response.json({ projectId: "p", userId: "u", project: "Sink", device: "Test", maxAttachmentBytes: 1e6 }, { headers: cors });
    if (req.method === "PUT") got.files.push(await req.text());
    else got.notes.push(await req.json());
    return Response.json({}, { headers: cors });
  },
});
const s = suite({ SINK_ERRATA_URL: `http://localhost:${errata.port}` });
afterAll(() => errata.stop(true));

s.it("Errata is off and not loaded until it's switched on in Settings", async () => {
  const page = await s.browser.open("#/settings");
  await page.locator("#errata").waitFor();
  expect(await page.locator("#errata-note").isVisible()).toBe(false);
  await page.keyboard.press("Alt+Shift+F");
  await page.waitForTimeout(300);
  expect(await page.locator("errata-dialog").count()).toBe(0);
  await page.locator("#errata").click();
  await page.locator("#errata-note").click();
  await page.locator("errata-dialog dialog[open]").waitFor();
  await page.keyboard.press("Escape");
  await eventually(async () => expect(await page.locator("errata-dialog").count()).toBe(0));
  await page.locator("#errata").click();
  await page.locator("#errata-note").waitFor({ state: "hidden" });
  await page.keyboard.press("Alt+Shift+F");
  await page.waitForTimeout(300);
  expect(await page.locator("errata-dialog").count()).toBe(0);
});

s.it("a note written over an open note is sent without naming it, and leaves it alone", async () => {
  await s.sink.note("Secret plans.md", "# Secret plans\n\nhello\n");
  const page = await s.browser.open("#/settings");
  await page.locator("#errata").click();
  await page.locator("#errata-note").waitFor();
  // Still on after a reload.
  await page.goto(`${s.sink.url}/#/n/Secret%20plans.md`);
  await page.reload();
  await page.locator("#note-editor .cm-content").click();
  await page.keyboard.press("Alt+Shift+F");
  await page.locator("errata-dialog input").first().fill(`http://localhost:${errata.port}/connect#ed_test`);
  await page.keyboard.press("Enter");
  await page.locator("errata-dialog textarea").click();
  await page.keyboard.type("n / the caret jumps");
  await page.locator("errata-dialog button", { hasText: "Send note" }).click();
  await eventually(async () => expect(got.files.length).toBe(1));
  const [note] = got.notes;
  expect(note.body).toBe("n / the caret jumps");
  expect(note.context.screen).toBe("#/n");
  expect(note.context.commit).toMatch(/^[0-9a-f]{7}$/);
  expect(JSON.stringify(note)).not.toContain("Secret");
  expect(note.attachments).toMatchObject([{ name: "route.json", shared: false }]);
  expect(JSON.parse(got.files[0]!).route).toBe("#/n/Secret%20plans.md");
  await eventually(async () => expect(await page.locator("errata-dialog").count()).toBe(0));
  expect(s.sink.read("Secret plans.md")).toBe("# Secret plans\n\nhello\n");
});
