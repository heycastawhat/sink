import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthEnv } from "./auth";
import { ClipError, extractArticle, fetchPage, readPage } from "./clip";
import { htmlToMarkdown, pageText } from "./html";
import { parseHTML } from "linkedom";
import { parseTodos } from "./todos";
import { openDb } from "./db";
import { Vault } from "./notes";
import { clipRoutes } from "./routes/clip";

const ARTICLE = `<!doctype html><html><head><title>Soup Weather | Example Blog</title>
<meta property="og:title" content="Soup Weather"><script>var tracker = "SCRIPT-NOISE";</script></head><body>
<nav><a href="/">Home</a><a href="/about">NAV-NOISE</a></nav>
<aside class="ad">BUY-NOW-NOISE</aside>
<article><h1>Soup Weather</h1>
<p>It was the <strong>coldest</strong> week of the year, so we made soup. Read the <a href="/recipes/lentil?x=(1)">lentil recipe</a> first, then
come back here for the story of how a pot, an onion and a very patient afternoon turned into dinner for six people on a rainy Tuesday.</p>
<p>Second paragraph with more words so the extractor is sure this is the article: stock, salt, a little lemon at the end, and bread from the bakery down the road.</p>
<img src="/img/pot.jpg" alt="A pot"><img src="data:image/png;base64,AAAA" alt="inline">
<h2>Ingredients</h2><ul><li>Onion</li><li>Lentils<ul><li>red</li></ul></li></ul>
<blockquote>Soup is just a hug in a bowl.</blockquote>
<pre>pot.heat()\npot.add("onion")</pre>
<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Onion</td><td>2 | 3</td></tr></table>
<p>Closing thoughts about the whole affair, including the part where the bread was nearly burnt, which is a story for another post altogether.</p></article>
<footer>FOOTER-NOISE</footer></body></html>`;

let server: ReturnType<typeof Bun.serve>;
let origin: string;
let vault: Vault;
let app: Hono<AuthEnv>;

const html = (body: string, init: ResponseInit = {}) => new Response(body, { ...init, headers: { "content-type": "text/html; charset=utf-8", ...init.headers } });

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/article") return html(ARTICLE);
      if (path === "/bare") return html("<html><body><div>Just a short line of text, no article.</div></body></html>");
      if (path === "/to-metadata") return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
      if (path === "/to-loopback-name") return Response.redirect(`http://localhost:${server.port}/article`, 302);
      if (path === "/to-ftp") return Response.redirect("ftp://example.com/x", 302);
      if (path === "/to-article") return Response.redirect("/article", 301);
      if (path === "/loop") return Response.redirect("/loop", 302);
      if (path === "/image") return new Response("x", { headers: { "content-type": "image/png" } });
      if (path === "/missing") return html("gone", { status: 404 });
      if (path === "/big") return html("<p>" + "a".repeat(3 * 1024 * 1024) + "</p>");
      if (path === "/big-streamed") {
        const chunk = new TextEncoder().encode("a".repeat(64 * 1024));
        let sent = 0;
        return html(new ReadableStream({ pull(c) { sent < 48 ? (c.enqueue(chunk), sent++) : c.close(); } }) as any);
      }
      return new Response("not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  vault = new Vault(openDb(":memory:"), mkdtempSync(join(tmpdir(), "sink-clip-")));
  app = new Hono<AuthEnv>();
  app.use("*", (c, next) => (c.set("subject", "me"), next()));
  app.route("/", clipRoutes(vault, "UTC", "127.0.0.1"));
});

afterAll(() => void server.stop(true));

const clip = (url: string, extra: object = {}, target = app) =>
  target.request("/clip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, ...extra }) });

describe("clipping a page", () => {
  test("saves the article as markdown with source and date", async () => {
    const res = await clip(`${origin}/article`, { folder: "Reading" });
    expect(res.status).toBe(201);
    const note = (await res.json()) as { path: string; title: string };
    expect(note.path).toBe("Reading/Soup Weather.md");
    const { content } = await vault.read(note.path);
    expect(content).toMatch(new RegExp(`^---\nsource: "${origin}/article"\nclipped: \\d{4}-\\d{2}-\\d{2}\n---\n\n# Soup Weather\n\n`));
    expect(content).toContain("the **coldest** week");
    expect(content).toContain(`[lentil recipe](${origin}/recipes/lentil?x=%281%29)`);
    expect(content).toContain(`![A pot](${origin}/img/pot.jpg)`);
    expect(content).not.toContain("data:image");
    expect(content).toContain("## Ingredients");
    expect(content).toMatch(/- Onion\n- Lentils\n {2}- red/);
    expect(content).toContain("> Soup is just a hug in a bowl.");
    expect(content).toContain('```\npot.heat()\npot.add("onion")\n```');
    expect(content).toContain("| Item | Qty |\n| --- | --- |\n| Onion | 2 \\| 3 |");
    expect(content.match(/^# /gm)).toHaveLength(1);
    for (const noise of ["SCRIPT-NOISE", "NAV-NOISE", "BUY-NOW-NOISE", "FOOTER-NOISE"]) expect(content).not.toContain(noise);
    // It's an ordinary note: indexed with its title.
    expect((await vault.read(note.path)).title).toBe("Soup Weather");
  });

  test("a second clip of the same page doesn't overwrite the first", async () => {
    const a = (await (await clip(`${origin}/article`)).json()) as any;
    const b = (await (await clip(`${origin}/article`)).json()) as any;
    expect(a.path).not.toBe(b.path);
  });

  test("follows redirects and records where the page ended up", async () => {
    const note = (await (await clip(`${origin}/to-article`)).json()) as any;
    expect((await vault.read(note.path)).content).toContain(`source: "${origin}/article"`);
  });

  test("takes the page's HTML from the browser instead of fetching it", async () => {
    const page = (await (await fetch(`${origin}/article`)).text()).replace("Soup Weather</h1>", "Soup Weather</h1><p>SIGNED-IN-ONLY</p>");
    const res = await clip("https://intranet.example/soup", { html: page });
    expect(res.status).toBe(201);
    const { content } = await vault.read(((await res.json()) as any).path);
    expect(content).toContain('source: "https://intranet.example/soup"');
    expect(content).toContain("the **coldest** week");
    expect((await clip("javascript:alert(1)", { html: page })).status).toBe(400);
  });

  test("a selection comes back as markdown and isn't saved", async () => {
    const before = vault.list().notes.length;
    const res = await clip("https://example.com/a/b", { html: '<p>Read <a href="../c">this</a> <em>now</em></p><ul><li>one</li></ul>', selection: true });
    expect(await res.json()).toEqual({ markdown: "Read [this](https://example.com/c) *now*\n\n- one" });
    expect(vault.list().notes.length).toBe(before);
    expect((await clip(`${origin}/article`, { selection: true })).status).toBe(400);
  });

  test("falls back to the page text when there's no article", async () => {
    const note = (await (await clip(`${origin}/bare`)).json()) as any;
    expect((await vault.read(note.path)).content).toContain("Just a short line of text");
  });
});

describe("clip safety", () => {
  const refused = (url: string) => expect(fetchPage(url)).rejects.toMatchObject({ status: 400 });

  test("refuses private, loopback, link-local and metadata addresses", async () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://127.1/",
      "http://2130706433/",
      "http://10.0.0.5/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[fd00::1]/",
      "http://[64:ff9b:1::a00:1]/", "http://[fec0::1]/", "http://[fe80::1]/",
      "http://localhost/",
    ]) {
      await refused(url);
    }
  });

  test("refuses anything but http and https", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/x", "javascript:alert(1)", "data:text/html,hi"]) await refused(url);
    await expect(fetchPage("not a url")).rejects.toMatchObject({ status: 400 });
  });

  test("checks every redirect hop", async () => {
    for (const path of ["/to-metadata", "/to-loopback-name", "/to-ftp"]) {
      const res = await clip(`${origin}${path}`);
      expect(res.status).toBe(400);
    }
    await expect(fetchPage(`${origin}/loop`, "127.0.0.1")).rejects.toMatchObject({ status: 502, message: "too many redirects" });
  });

  test("the exemption is for the one host only", async () => {
    await expect(fetchPage(`http://localhost:${server.port}/article`, "127.0.0.1")).rejects.toMatchObject({ status: 400 });
  });

  test("only web pages, within the size cap", async () => {
    expect((await clip(`${origin}/image`)).status).toBe(415);
    expect((await clip(`${origin}/missing`)).status).toBe(502);
    expect((await clip(`${origin}/big`)).status).toBe(413);
    expect((await clip(`${origin}/big-streamed`)).status).toBe(413);
  });

  test("fetch failures say nothing about what's behind the address", async () => {
    const closed = await fetchPage("http://127.0.0.1:1/", "127.0.0.1").catch((e) => e);
    expect(closed).toBeInstanceOf(ClipError);
    expect(closed.message).toBe("couldn't fetch that page");
  });

  test("a server that never answers runs out of time", async () => {
    const silent = createServer((s) => s.on("error", () => {})).listen(0, "127.0.0.1");
    await new Promise((r) => silent.once("listening", r));
    try {
      const late = await fetchPage(`http://127.0.0.1:${(silent.address() as AddressInfo).port}/`, "127.0.0.1", 200).catch((e) => e);
      expect(late.message).toBe("the page took too long to load");
    } finally {
      silent.close();
    }
  });

  test("a page sent compressed without being asked is unpacked, within the size cap", async () => {
    const pages: Record<string, [string, Uint8Array]> = {
      "/gzip": ["gzip", gzipSync("<p>Hello</p>")],
      "/br": ["br", brotliCompressSync("<p>Hello</p>")],
      "/bomb": ["gzip", gzipSync(Buffer.alloc(20 * 1024 * 1024))],
    };
    const packed = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const [encoding, body] = pages[new URL(req.url).pathname]!;
        return new Response(body, { headers: { "content-type": "text/html", "content-encoding": encoding } });
      },
    });
    const at = (path: string) => fetchPage(`http://127.0.0.1:${packed.port}${path}`, "127.0.0.1");
    try {
      expect((await at("/gzip")).html).toBe("<p>Hello</p>");
      expect((await at("/br")).html).toBe("<p>Hello</p>");
      expect((await at("/bomb").catch((e) => e)).status).toBe(413);
    } finally {
      packed.stop(true);
    }
  });

  test("is rate limited per account", async () => {
    const fresh = new Hono<AuthEnv>();
    fresh.use("*", (c, next) => (c.set("subject", "me"), next()));
    fresh.route("/", clipRoutes(vault, "UTC"));
    for (let i = 0; i < 20; i++) expect((await clip("ftp://x", {}, fresh)).status).toBe(400);
    expect((await clip("ftp://x", {}, fresh)).status).toBe(429);
  });

  test("rejects a bad body", async () => {
    expect((await app.request("/clip", { method: "POST", body: "nope" })).status).toBe(400);
    expect((await clip(`${origin}/article`, { folder: "../x" })).status).toBeGreaterThanOrEqual(400);
  });
});

describe("finding the article", () => {
  test("a page may leave out <html>, <head> and <body>", () => {
    expect(extractArticle("just text", "https://example.com/a")).toEqual({ title: "example.com", markdown: "just text" });
    expect(extractArticle("<!doctype html><title>Minimal</title><p>Hi there", "https://example.com/a")).toEqual({ title: "Minimal", markdown: "Hi there" });
  });

  test("links follow the page's <base>", () => {
    const page = `<html><head><title>T</title><base href="/docs/"></head><body><p>Read <a href="setup">this</a></p></body></html>`;
    expect(extractArticle(page, "https://example.com/a/b").markdown).toContain("(https://example.com/docs/setup)");
  });

  test("a description keeps its quotes and angle brackets, and counts under either name", () => {
    expect(pageText(`<meta name="description" content="Home > Don't stop"><body>x</body>`)).toBe("Description: Home > Don't stop\n\nx");
    expect(pageText(`<meta name="twitter:description" property="og:description" content='The "best"'><body>x</body>`)).toBe('Description: The "best"\n\nx');
  });

  test("markup made to be slow is refused or read quickly", () => {
    const started = performance.now();
    expect(() => extractArticle("<div>x".repeat(1000), "https://example.com/")).toThrow("too complicated");
    for (const tag of ["<article ", "<script >", "<meta ", '<meta name="', "<title ", "<body ", "<"]) pageText(tag.repeat(50_000));
    const md = (html: string) => htmlToMarkdown(parseHTML(`<html><body>${html}</body></html>`).document.body as any, "https://example.com/");
    md(`<pre>${" ".repeat(100_000)}x</pre>`);
    md(`<b>x${"<br>".repeat(20_000)}x</b>`);
    md("<ul><div>".repeat(60) + "x");
    expect(performance.now() - started).toBeLessThan(4000);
  });
});

describe("page text as markdown", () => {
  const md = (html: string) => htmlToMarkdown(parseHTML(`<html><body>${html}</body></html>`).document.body as any, "https://example.com/a/");

  test("code blocks keep blank lines and <br> line breaks", () => {
    expect(md("<pre>def a():\n    pass\n\n\ndef b():\n    pass</pre>")).toBe("```\ndef a():\n    pass\n\n\ndef b():\n    pass\n```");
    expect(md("<pre><code>npm install<br>npm start</code></pre>")).toBe("```\nnpm install\nnpm start\n```");
  });

  test("a nested table's cells appear once", () => {
    const out = md("<table><tr><td><table><tr><td>inner</td></tr></table></td><td>outer</td></tr></table>");
    expect(out.match(/inner/g)).toHaveLength(1);
    expect(md("<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>")).toBe("| A |\n| --- |\n| 1 |");
  });

  test("a link around blocks stays a link", () => {
    expect(md('<a href="/x"><h3>Title</h3><p>Summary</p></a>')).toBe("[Title Summary](https://example.com/x)");
  });

  test("text that looks like markup stays text", () => {
    expect(md("<p>See [[Wiki]], 50%% off, #sale and *stars*.</p>")).toBe(String.raw`See \[\[Wiki\]\], 50%\% off, \#sale and \*stars\*.`);
    expect(md("<p>- [ ] not a todo</p><p># not a heading</p><p>1. not a list</p><p>snake_case</p>")).toBe(
      String.raw`\- \[ \] not a todo` + "\n\n" + String.raw`\# not a heading` + "\n\n" + String.raw`1\. not a list` + "\n\nsnake_case",
    );
    expect(parseTodos(md("<p>- [ ] not a todo</p>"), "UTC")).toEqual([]);
  });

  test("markup in a page's text stays text wherever a line starts", () => {
    expect(md("<p>Use the &lt;details&gt; tag</p>")).toBe(String.raw`Use the \<details> tag`);
    expect(md("<p>~~~ wave</p><div># one</div><p>a<br># two<br>---</p>")).toBe(String.raw`\~~~ wave` + "\n\n" + String.raw`\# one` + "\n\na\n" + String.raw`\# two` + "\n" + String.raw`\---`);
  });

  test("bold around blocks or inside bold leaves no stray asterisks, and an empty heading no #", () => {
    expect(md("<b><h2>Head</h2><p>text</p></b>")).toBe("## Head\n\ntext");
    expect(md("<p><strong><b>x</b></strong> <em><b>y</b></em></p>")).toBe("**x** ***y***");
    expect(md("<h2></h2><p>a</p>")).toBe("a");
  });

  test("lists keep their numbering and items in wrappers; tables their caption and columns", () => {
    expect(md('<ol start="5"><li>a</li><li>b</li></ol>')).toBe("5. a\n6. b");
    expect(md("<ul><div><li>a</li></div><li>b</li></ul>")).toBe("- a\n- b");
    expect(md("<table><caption>Ages</caption><tr><th colspan=2>Name</th><th>Age</th></tr><tr><td>A</td><td>B</td><td>3</td></tr></table>")).toBe(
      "Ages\n\n| Name |  | Age |\n| --- | --- | --- |\n| A | B | 3 |",
    );
  });

  test("an image with a placeholder uses its real address", () => {
    expect(md('<img src="data:image/gif;base64,AA" data-src="/r.png" alt="x">')).toBe("![x](https://example.com/r.png)");
  });

  test("anchors without an address stay text, and a list nested without its <li> is kept", () => {
    expect(md(`<p>See <a name="top">the anchor</a> and <img alt="x"></p>`)).toBe("See the anchor and");
    expect(md("<ul><li>a</li><ul><li>b</li></ul><li>c</li></ul>")).toBe("- a\n  - b\n- c");
  });

  test("code with backticks in it keeps its fences", () => {
    expect(md("<p><code>a`b</code></p>")).toBe("``a`b``");
    expect(md("<pre>```\nx\n```</pre>")).toBe("````\n```\nx\n```\n````");
    expect(md("<p><code>[[x]] %%</code></p>")).toBe("`[[x]] %%`");
  });
});

test("a page that declares its charset in a meta tag is decoded with it", async () => {
  const page = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"><title>Menu</title></head><body><p>Caf'), Buffer.from([0xe9]), Buffer.from("</p></body></html>")]);
  const old = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
  try {
    expect((await fetchPage(`http://127.0.0.1:${old.port}/`, "127.0.0.1")).html).toContain("Café");
  } finally {
    old.stop(true);
  }
});

describe("reading a page in a worker", () => {
  const URL_ = "https://example.com/a";
  // About 5 s of work inside the limits.
  const SLOW = `<html><body>${("<div class=a>".repeat(40) + "some text, with commas, and words long enough to count" + "</div>".repeat(40)).repeat(1000)}</body></html>`;

  test("gives what reading it here does, refusals included", async () => {
    expect(await readPage(ARTICLE, URL_)).toEqual(extractArticle(ARTICLE, URL_));
    expect(await readPage("<p>Hi <a href=b>there</a>", URL_, true)).toEqual({ title: "", markdown: "Hi [there](https://example.com/b)" });
    const refused = await readPage("<div>x".repeat(1000), URL_).catch((e) => e);
    expect(refused).toBeInstanceOf(ClipError);
    expect(refused).toMatchObject({ status: 413, message: "that page is too complicated to clip" });
  });

  test("a slow one doesn't hold up the server, and is stopped when its time is up", async () => {
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 10);
    const err = await readPage(SLOW, URL_, false, 1500).catch((e) => e);
    clearInterval(beat);
    expect(err).toMatchObject({ status: 413 });
    expect(longest).toBeLessThan(500);
    // Really stopped: the processor is idle again.
    await Bun.sleep(1000);
    const cpu = process.cpuUsage();
    await Bun.sleep(500);
    expect(process.cpuUsage(cpu).user / 1000).toBeLessThan(250);
  });
});
