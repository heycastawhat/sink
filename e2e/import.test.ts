import { expect } from "bun:test";
import { ZipWriter } from "../server/src/zip";
import { eventually, suite } from "./harness";

const s = suite();
const id = (n: number) => String(n).repeat(32);

/** Runs `fn` with the web app's relative, cookie-signed requests going to this file's server. */
async function signedIn<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = ((path: string, init: RequestInit = {}) =>
    real(s.sink.url + path, { ...init, headers: { ...(init.headers as object), authorization: `Bearer ${s.sink.token}` } })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}
async function notion(files: Record<string, string>) {
  const { importNotion } = await import("../web/src/notion-import.js");
  const zip = new ZipWriter();
  for (const [name, text] of Object.entries(files)) zip.add(name, new TextEncoder().encode(text));
  return signedIn(() => importNotion([new File([zip.finish()], "export.zip")]));
}

s.it("Notion pages and images with brackets in their names stay linked, in tables too", async () => {
  expect(
    await notion({
      [`Home ${id(1)}.md`]: `# Home\n\n[Plan (v2)](Plan%20(v2)%20${id(2)}.md)\n\n![shot](Home%20${id(1)}/shot(1).png)\n\n| Page | State |\n| --- | --- |\n| [Trip](Trip%20${id(3)}.md) | Done |\n`,
      [`Plan (v2) ${id(2)}.md`]: "# Plan (v2)\n",
      [`Trip ${id(3)}.md`]: "# Trip\n",
      [`Home ${id(1)}/shot(1).png`]: "png",
    }),
  ).toEqual({ imported: 3, skipped: 0, failed: 0 });
  const home = s.sink.read("Notion/Home.md")!;
  expect(home).toContain("| [[Notion/Trip\\|Trip]] | Done |");
  expect(home).toContain("[[Notion/Plan (v2)|Plan (v2)]]");
  expect(home).toContain("![[shot(1).png]]");
});

s.it("a page inside a Notion database row keeps its first paragraph", async () => {
  await notion({
    [`Tasks ${id(4)}.csv`]: "Name,Status\nReport,Open\n",
    [`Tasks ${id(4)}/Report ${id(5)}.md`]: "# Report\n\nStatus: Open\n\nBody\n",
    [`Tasks ${id(4)}/Report ${id(5)}/Calls ${id(6)}.md`]: "# Calls\n\nReminder: ring the bank\n\nMore\n",
  });
  expect(s.sink.read("Notion/Tasks/Report.md")).toStartWith("---\nStatus: Open\n---\n");
  expect(s.sink.read("Notion/Tasks/Report/Calls.md")).toBe("# Calls\n\nReminder: ring the bank\n\nMore\n");
});

s.it("importing the same Keep export twice skips a long title cut inside an emoji", async () => {
  const { importKeep } = await import("../web/src/keep-import.js");
  const files = [new File([JSON.stringify({ title: `${"a".repeat(59)}🎉 party plans`, textContent: "Cake" })], "note.json")];
  expect(await signedIn(() => importKeep(files))).toEqual({ imported: 1, skipped: 0, failed: 0 });
  await Bun.sleep(1500);
  expect(await signedIn(() => importKeep(files))).toEqual({ imported: 0, skipped: 1, failed: 0 });
});

s.it("a public page keeps the text of links to a heading in the same note", async () => {
  await s.sink.api("/publish", { method: "PUT", json: { handle: "sam" } });
  await s.sink.note("Guide.md", "---\npublish: true\n---\n# Guide\n\nSee [[#Setup]] first.\n\n## Setup\n");
  const page = await s.browser.page(await s.browser.profile(false));
  await page.goto(`${s.sink.url}/public/sam/Guide`);
  await page.locator("#editor .cm-content").waitFor();
  expect(await page.locator("#editor .cm-content").innerText()).toMatch(/See #?Setup first/);
});

s.it("board text with a ## line is not copied on every save", async () => {
  const text = "Plan\n## Later\nbuy milk";
  const el = { id: "abcdefgh", type: "text", x: 0, y: 0, width: 100, height: 50, angle: 0, strokeColor: "#000", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: [], updated: 1, link: null, locked: false, text, originalText: text, fontSize: 20, fontFamily: 1, textAlign: "left", verticalAlign: "top", containerId: null, lineHeight: 1.25, autoResize: true };
  await s.sink.note("B.excalidraw.md", `---\n\nexcalidraw-plugin: parsed\n\n---\n\n# Excalidraw Data\n\n## Text Elements\n${text} ^abcdefgh\n\n%%\n## Drawing\n\`\`\`json\n${JSON.stringify({ type: "excalidraw", version: 2, elements: [el], appState: {}, files: {} })}\n\`\`\`\n%%\n`);
  for (let i = 0; i < 2; i++) {
    const page = await s.browser.open("#/n/B.excalidraw.md");
    const canvas = page.locator("canvas.interactive");
    await canvas.waitFor();
    await page.locator('label:has([data-testid="toolbar-rectangle"])').click();
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + 300, box.y + 400);
    await page.mouse.down();
    await page.mouse.move(box.x + 400, box.y + 500, { steps: 4 });
    await page.mouse.up();
    await eventually(async () => expect(s.sink.read("B.excalidraw.md")!.match(/"type":\s*"rectangle"/g)).toHaveLength(i + 1));
    await page.close();
  }
  expect(s.sink.read("B.excalidraw.md")!.split("## Drawing")[0]!.match(/^## Later/gm)).toHaveLength(1);
});
