import { describe, expect, test, beforeEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { Auth } from "./auth";
import { Oidc } from "./oidc";
import { Vault, type VaultEvent } from "./notes";
import { PluginHost, type BuiltinPlugin } from "./plugins";
import { createApp } from "./app";
import { daily } from "./builtin/daily";
import { webhooksPlugin } from "./builtin/webhooks";
import { localIso } from "./time";
import { Users } from "./users";

const PUBLIC = "https://sink.test";

function writePlugin(root: string, id: string, files: Record<string, string>) {
  mkdirSync(join(root, id), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, id, name), body);
}

async function setup(opts: { builtins?: BuiltinPlugin[]; env?: Record<string, string>; disabled?: string[]; plugins?: (dir: string) => void } = {}) {
  const db = openDb(":memory:");
  const vaultDir = mkdtempSync(join(tmpdir(), "sink-vault-"));
  const pluginsDir = mkdtempSync(join(tmpdir(), "sink-plugins-"));
  opts.plugins?.(pluginsDir);
  const vault = new Vault(db, vaultDir, "UTC");
  const host = new PluginHost(vault, { timeZone: "UTC", dir: pluginsDir, disabled: opts.disabled, env: opts.env ?? {} });
  await host.load(opts.builtins ?? []);
  const auth = new Auth(db);
  const oidc = new Oidc({ issuer: "https://auth.test/", clientId: "x", clientSecret: "", allowedUsers: [], allowedGroups: [], allowAnyone: true });
  const users = new Users(db, { db, vault }, { dir: mkdtempSync(join(tmpdir(), "sink-users-")) });
  const app = createApp({
    db,
    vault,
    plugins: host,
    users,
    auth,
    oidc,
    config: { secureCookies: false, maxUploadBytes: 1024 * 1024, webDir: undefined, publicUrls: [PUBLIC], timeZone: "UTC" },
  });
  const token = auth.issueToken("test", "me");
  const req = (method: string, path: string, body?: unknown, tok = token) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { db, vault, vaultDir, host, app, auth, token, req };
}

const HELLO_SERVER = `
export default function setup(sink) {
  const seen = [];
  sink.on((e) => { seen.push(e.type + " " + e.path); });
  sink.routes.get("/seen", (c) => c.json({ seen, greeting: sink.env("GREETING", "hi") }));
  sink.mcpTool("shout", { description: "Shout text", inputSchema: {} }, async () => "HELLO");
}
`;

describe("plugin host", () => {
  test("loads a plugin folder: routes, events, settings, client files, assistant tools", async () => {
    const s = await setup({
      env: { SINK_PLUGIN_HELLO_GREETING: "kia ora" },
      plugins: (dir) =>
        writePlugin(dir, "hello", {
          "plugin.json": JSON.stringify({ id: "hello", name: "Hello", version: "1.0.0", server: "server.ts", client: "client.js", styles: "styles.css" }),
          "server.ts": HELLO_SERVER,
          "client.js": "export default (sink) => sink.command({ id: 'hi', name: 'Say hi', run: (ctx) => ctx.insert('hi') });",
          "styles.css": ".hello { color: red }",
        }),
    });
    const list = ((await (await s.req("GET", "/api/plugins")).json()) as any).plugins;
    expect(list).toEqual([
      expect.objectContaining({ id: "hello", builtin: false, client: "/plugins/hello/client.js", styles: "/plugins/hello/styles.css" }),
    ]);

    await s.req("POST", "/api/notes", { title: "One", content: "# One" });
    await new Promise((r) => setTimeout(r, 10));
    const seen = (await (await s.req("GET", "/api/plugins/hello/seen")).json()) as any;
    expect(seen).toEqual({ seen: ["note.created One.md"], greeting: "kia ora" });

    const js = await s.req("GET", "/plugins/hello/client.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await s.req("GET", "/plugins/hello/..%2F..%2Fetc%2Fpasswd")).status).toBe(404);
    expect((await s.req("GET", "/plugins/hello/server.ts")).status).toBe(404); // not a client file type
    expect((await s.app.request("/plugins/hello/client.js")).status).toBe(401);
    // The owner's plugins, so not for another account.
    expect((await s.req("GET", "/plugins/hello/client.js", undefined, s.auth.issueToken("test", "someone-else"))).status).toBe(404);
    expect((await s.req("GET", "/plugins/hello/client.js", undefined, s.auth.issueToken("assistant", "me", "mcp"))).status).toBe(403);

    const mcp = await s.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${s.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hello_shout", arguments: {} } }),
    });
    expect(((await mcp.json()) as any).result.content[0].text).toBe("HELLO");

    // Plugins work on the owner's vault, so another account doesn't get them.
    const other = s.auth.issueToken("test", "someone-else");
    expect(((await (await s.req("GET", "/api/plugins", undefined, other)).json()) as any).plugins).toEqual([]);
    expect((await s.req("GET", "/api/plugins/hello/seen", undefined, other)).status).toBe(404);
  });

  test("a broken plugin is skipped; disabled ones don't load", async () => {
    const s = await setup({
      disabled: ["off"],
      plugins: (dir) => {
        writePlugin(dir, "broken", { "plugin.json": "{ nope" });
        writePlugin(dir, "bad-id", { "plugin.json": JSON.stringify({ id: "Bad Id!" }) });
        writePlugin(dir, "throws", { "plugin.json": JSON.stringify({ id: "throws", server: "server.ts" }), "server.ts": "export default () => { throw new Error('boom') }" });
        writePlugin(dir, "off", { "plugin.json": JSON.stringify({ id: "off", name: "Off" }) });
        writePlugin(dir, "fine", { "plugin.json": JSON.stringify({ id: "fine", name: "Fine" }) });
      },
    });
    expect(s.host.list().map((p) => p.id)).toEqual(["fine"]);
  });

  test("a plugin whose setup fails leaves nothing running", async () => {
    const s = await setup({
      plugins: (dir) => {
        writePlugin(dir, "half", {
          "plugin.json": JSON.stringify({ id: "half", server: "server.ts" }),
          "server.ts": `export default function setup(sink) {
            sink.mcpTool("x", { description: "x", inputSchema: {} }, async () => "x");
            sink.on(() => { globalThis.halfPluginRan = true; });
            throw new Error("no settings");
          }`,
        });
        // What's thrown needn't be an Error.
        writePlugin(dir, "nothing", { "plugin.json": JSON.stringify({ id: "nothing", server: "server.ts" }), "server.ts": "export default () => { throw undefined; };" });
      },
    });
    await s.vault.write("One.md", "# One", null);
    await Bun.sleep(5);
    expect(s.host.plugins).toEqual([]);
    expect(s.host.tools).toEqual([]);
    expect((globalThis as any).halfPluginRan).toBeUndefined();
  });

  test("a plugin's bad tool is left out, and the other tools still work", async () => {
    const s = await setup({
      plugins: (dir) =>
        writePlugin(dir, "search", {
          "plugin.json": JSON.stringify({ id: "search", server: "server.ts" }),
          "server.ts": `export default function setup(sink) {
            const def = { description: "x", inputSchema: {} };
            sink.mcpTool("notes", def, async () => "taken: Sink has a search_notes");
            sink.mcpTool("json", { description: "x", inputSchema: { type: "object" } }, async () => "not a zod schema");
            sink.mcpTool("quiet", def, async () => {});
            sink.mcpTool("fails", def, async () => { throw "boom"; });
            sink.mcpTool("greet", { description: "x", inputSchema: { name: sink.z.string() } }, async ({ name }) => "Hi " + name);
          }`,
        }),
    });
    const rpc = async (method: string, params: object) => {
      const res = await s.app.request("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${s.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return ((await res.json()) as any).result;
    };
    const names = (await rpc("tools/list", {})).tools.map((t: any) => t.name);
    expect(names).toContain("read_note");
    expect(names.filter((n: string) => n.startsWith("search_"))).toEqual(["search_notes", "search_quiet", "search_fails", "search_greet"]);
    expect((await rpc("tools/call", { name: "search_quiet", arguments: {} })).content[0].text).toBe("done");
    expect(await rpc("tools/call", { name: "search_fails", arguments: {} })).toEqual({ content: [{ type: "text", text: "boom" }], isError: true });
    expect((await rpc("tools/call", { name: "search_greet", arguments: { name: "Sam" } })).content[0].text).toBe("Hi Sam");
  });

  test("a monthly job doesn't run at once", async () => {
    let runs = 0;
    const s = await setup({ builtins: [{ id: "monthly", name: "Monthly", setup: (sink) => sink.every(30 * 24 * 60 * 60 * 1000, () => void runs++) }] });
    await Bun.sleep(30);
    s.host.stop();
    expect(runs).toBe(0);
  });

  test("the vault reports every kind of change", async () => {
    const s = await setup();
    const events: VaultEvent[] = [];
    s.vault.events.on("event", (e: VaultEvent) => events.push(e));
    const a = await s.vault.create("Work", "Plan", "# Plan\n- [ ] ship");
    await s.vault.write(a.path, "# Plan\n- [ ] ship\n- [ ] celebrate", a.hash);
    await s.vault.move("Work", "Archive");
    await s.req("POST", "/api/todos/toggle", { path: "Archive/Plan.md", line: 1, raw: "- [ ] ship", done: true });
    writeFileSync(join(s.vaultDir, "Outside.md"), "made in Obsidian");
    await s.vault.scan();
    const later = new Date(Date.now() + 5000);
    writeFileSync(join(s.vaultDir, "Outside.md"), "edited in Obsidian");
    utimesSync(join(s.vaultDir, "Outside.md"), later, later);
    await s.vault.scan();
    await s.vault.trash("Archive/Plan.md");
    expect(events.map((e) => `${e.type} ${e.path}${"from" in e ? ` <- ${e.from}` : ""} (${e.source})`)).toEqual([
      "note.created Work/Plan.md (sink)",
      "note.updated Work/Plan.md (sink)",
      "note.moved Archive/Plan.md <- Work/Plan.md (sink)",
      "note.updated Archive/Plan.md (sink)",
      "todo.done Archive/Plan.md (sink)",
      "note.created Outside.md (external)",
      "note.updated Outside.md (external)",
      "note.deleted Archive/Plan.md (sink)",
    ]);
    expect(events.find((e) => e.type === "todo.done")).toMatchObject({ text: "ship" });
  });
});

describe("built-in plugins", () => {
  test("daily notes fill in a template's date format", async () => {
    const s = await setup({ builtins: [daily] });
    await s.vault.write("Templates/Daily.md", "# {{date:YYYY}} week\n", null);
    const { path } = (await (await s.req("POST", "/api/plugins/daily/today")).json()) as any;
    expect((await s.vault.read(path)).content).toBe(`# ${localIso(new Date(), "UTC").slice(0, 4)} week\n`);
  });

  test("daily notes: today's note from the template, Today route, assistant tool", async () => {
    const s = await setup({ builtins: [daily] });
    await s.vault.write("Templates/Daily.md", "# {{date}}\n\nStarted at {{time}}\n\n## Todo\n", null);
    const today = localIso(new Date(), "UTC").slice(0, 10);
    const { path } = (await (await s.req("POST", "/api/plugins/daily/today")).json()) as any;
    expect(path).toBe(`Daily/${today}.md`);
    expect(readFileSync(join(s.vaultDir, path), "utf8")).toMatch(new RegExp(`^# ${today}\\n\\nStarted at \\d\\d:\\d\\d\\n\\n## Todo\\n$`));
    // Asking again doesn't overwrite it.
    await s.vault.write(path, (await s.vault.read(path)).content + "kept\n", (await s.vault.read(path)).hash);
    expect(((await (await s.req("POST", "/api/plugins/daily/today")).json()) as any).path).toBe(path);
    expect(readFileSync(join(s.vaultDir, path), "utf8")).toEndWith("kept\n");

    const tool = s.host.tools.find((t) => t.name === "daily_append")!;
    expect(await tool.handler({ text: "- [ ] call mum" })).toEqual({ appended_to: path });
    expect(readFileSync(join(s.vaultDir, path), "utf8")).toEndWith("kept\n- [ ] call mum\n");
  });

  test("webhooks: off without URLs; signed, filtered, typing settles before note.updated, retries", async () => {
    expect((await setup({ builtins: [webhooksPlugin()] })).host.list()).toEqual([]);

    const calls: { url: string; headers: Headers; body: string }[] = [];
    let failFirst = true;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      if (url.includes("flaky") && failFirst) {
        failFirst = false;
        return new Response("down", { status: 503 });
      }
      return new Response("ok");
    }) as unknown as typeof fetch;
    const s = await setup({
      builtins: [webhooksPlugin(fakeFetch, [5])],
      env: {
        SINK_PLUGIN_WEBHOOKS_URLS: "https://hooks.test/a, https://flaky.test/b",
        SINK_PLUGIN_WEBHOOKS_SECRET: "shh",
        SINK_PLUGIN_WEBHOOKS_EVENTS: "note.created,note.updated",
        SINK_PLUGIN_WEBHOOKS_QUIET_MS: "400",
      },
    });
    const n = await s.vault.create("", "Draft", "a");
    let hash = n.hash;
    for (const text of ["ab", "abc", "abcd"]) hash = (await s.vault.write(n.path, text, hash)).hash;
    await s.vault.trash(n.path); // filtered out
    await new Promise((r) => setTimeout(r, 800));

    const toA = calls.filter((c) => c.url.includes("hooks.test"));
    expect(toA.map((c) => JSON.parse(c.body).event)).toEqual(["note.created"]);
    // The burst of edits was cancelled by the delete, so no stale "updated" follows it.
    const body = toA[0]!.body;
    expect(JSON.parse(body)).toMatchObject({ event: "note.created", path: "Draft.md", title: "Draft", source: "sink" });
    expect(toA[0]!.headers.get("x-sink-signature")).toBe("sha256=" + new Bun.CryptoHasher("sha256", "shh").update(body).digest("hex"));
    expect(calls.filter((c) => c.url.includes("flaky"))).toHaveLength(2);

    calls.length = 0;
    const m = await s.vault.create("", "Second", "x");
    hash = m.hash;
    for (const text of ["xy", "xyz"]) hash = (await s.vault.write(m.path, text, hash)).hash;
    await new Promise((r) => setTimeout(r, 800));
    expect(calls.filter((c) => c.url.includes("hooks.test")).map((c) => JSON.parse(c.body).event)).toEqual(["note.created", "note.updated"]);

    // Edit then rename within the quiet time: the update follows the note to its new path, never the old one.
    calls.length = 0;
    hash = (await s.vault.write(m.path, "moved soon", hash)).hash;
    await s.vault.move(m.path, "Renamed.md");
    await new Promise((r) => setTimeout(r, 800));
    expect(calls.filter((c) => c.url.includes("hooks.test")).map((c) => JSON.parse(c.body).path)).toEqual(["Renamed.md"]);

    // A todo event for the same note doesn't swallow its waiting update.
    calls.length = 0;
    hash = (await s.vault.write("Renamed.md", "- [ ] milk", hash)).hash;
    s.vault.emit({ type: "todo.done", path: "Renamed.md", text: "milk", source: "sink" });
    await new Promise((r) => setTimeout(r, 800));
    expect(calls.filter((c) => c.url.includes("hooks.test")).map((c) => JSON.parse(c.body).event)).toEqual(["note.updated"]);
  });

  test("a webhook address that redirects still gets the event", async () => {
    const got: string[] = [];
    const hook = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/old") return Response.redirect("/older", 301);
        // Often more than once: to https, then to the address with a slash on the end.
        if (pathname === "/older") return Response.redirect("/new", 308);
        got.push(`${req.method} ${((await req.json().catch(() => ({}))) as any).event}`);
        return new Response("ok");
      },
    });
    try {
      const s = await setup({ builtins: [webhooksPlugin(fetch, [])], env: { SINK_PLUGIN_WEBHOOKS_URLS: `http://127.0.0.1:${hook.port}/old` } });
      await s.vault.write("One.md", "# One", null);
      for (let i = 0; i < 100 && !got.length; i++) await Bun.sleep(10);
      expect(got).toEqual(["POST note.created"]);
    } finally {
      hook.stop(true);
    }
  });

  test("a webhook isn't delivered to a file its address redirects to", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "sink-hook-")), "x.txt");
    writeFileSync(file, "x");
    const asked: string[] = [];
    const moved = (async (url: string, init: RequestInit) => {
      asked.push(url);
      return url.startsWith("https:") ? new Response(null, { status: 307, headers: { location: `file://${file}` } }) : fetch(url, init);
    }) as typeof fetch;
    const s = await setup({ builtins: [webhooksPlugin(moved, [1])], env: { SINK_PLUGIN_WEBHOOKS_URLS: "https://hooks.test/a" } });
    await s.vault.write("One.md", "# One", null);
    for (let i = 0; i < 100 && asked.length < 2; i++) await Bun.sleep(10);
    expect(asked).toEqual(["https://hooks.test/a", "https://hooks.test/a"]);
  });

  test("an assistant can't publish a note by any route that writes to it", async () => {
    const s = await setup({ builtins: [daily] });
    const mcp = s.auth.issueToken("assistant", "me", "mcp");
    const publish = () => s.db.query<{ path: string; publish: number }, []>("SELECT path, publish FROM notes WHERE publish = 1").all();

    // Unclosed frontmatter in today's note, closed by appending "---" through the daily note's tool.
    const today = localIso(new Date(), "UTC").slice(0, 10);
    await s.vault.write(`Daily/${today}.md`, "---\npublish: true", null);
    const call = await s.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${mcp}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "daily_append", arguments: { text: "---" } } }),
    });
    expect(((await call.json()) as any).result.isError).toBe(true);

    // A todo "inside" frontmatter whose replacement line drops the key that kept it private.
    await s.vault.write("Secret.md", "---\npublish: true\npublish: false\n- [x] t\n---\n# Secret\n", null);
    const toggle = await s.req("POST", "/api/todos/toggle", { path: "Secret.md", line: 3, raw: "- [x] t", done: false, next: "publish: false" }, mcp);
    expect(toggle.status).not.toBe(200);
    expect(publish()).toEqual([]);

    // The owner still can.
    expect((await s.req("POST", "/api/todos/toggle", { path: "Secret.md", line: 3, raw: "- [x] t", done: false, next: "publish: false" })).status).toBe(200);
    expect(publish().map((n) => n.path)).toEqual(["Secret.md"]);
  });
});

describe("plugins that misbehave", () => {
  test("a setup or a module that never finishes is skipped, and adds nothing later", async () => {
    const vault = new Vault(openDb(":memory:"), mkdtempSync(join(tmpdir(), "sink-vault-")), "UTC");
    const dir = mkdtempSync(join(tmpdir(), "sink-plugins-"));
    writePlugin(dir, "stuck", {
      "plugin.json": JSON.stringify({ id: "stuck", name: "Stuck", server: "server.ts" }),
      "server.ts": "await new Promise(() => {}); export default () => {};",
    });
    const heard: string[] = [];
    let go = () => {};
    const slow: BuiltinPlugin = {
      id: "slow",
      name: "Slow",
      async setup(sink) {
        sink.on((e) => void heard.push(`before ${e.type}`));
        await new Promise<void>((resolve) => (go = resolve));
        sink.on((e) => void heard.push(`after ${e.type}`));
        sink.mcpTool("late", { description: "x", inputSchema: {} }, async () => "x");
      },
    };
    const fine: BuiltinPlugin = { id: "fine", name: "Fine", setup: async (sink) => sink.on((e) => void heard.push(`fine ${e.type}`)) };
    const host = new PluginHost(vault, { timeZone: "UTC", dir, env: {}, startMs: 100 });
    // As the plugins folder's are: a built-in one that fails is Sink's own mistake.
    await expect(host.load([slow])).rejects.toThrow("took more than");
    await host.load([fine]);
    expect(host.plugins.map((p) => p.id)).toEqual(["fine"]);
    go();
    await Bun.sleep(10);
    await vault.write("A.md", "x", null);
    await Bun.sleep(10);
    expect(heard).toEqual(["fine note.created"]);
    expect(host.tools).toEqual([]);
  });

  /** The real server, started with a plugin whose server.ts is `code`. */
  const run = (code: string, env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sink-run-"));
    writePlugin(join(dir, "plugins"), "bad", { "plugin.json": JSON.stringify({ id: "bad", name: "Bad", server: "server.ts" }), "server.ts": code });
    return Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
      cwd: dir,
      env: {
        PATH: process.env.PATH!,
        SINK_DATA_DIR: join(dir, "data"),
        SINK_PLUGINS_DIR: join(dir, "plugins"),
        SINK_PORT: "0",
        SINK_PUBLIC_URLS: "http://localhost",
        SINK_OIDC_ISSUER: "https://auth.test/",
        SINK_OIDC_CLIENT_ID: "x",
        SINK_OIDC_ALLOW_ANY_USER: "true",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  };

  test("a plugin's forgotten promise failing doesn't stop the server", async () => {
    const proc = run(`export default () => { void Promise.reject(new Error("at setup")); setTimeout(async () => { throw new Error("later on"); }, 300); };`);
    let port = "";
    let out = "";
    for await (const chunk of proc.stdout) {
      out += new TextDecoder().decode(chunk);
      port = /listening on :(\d+)/.exec(out)?.[1] ?? "";
      if (port) break;
    }
    expect(port).not.toBe("");
    await Bun.sleep(600);
    expect((await fetch(`http://localhost:${port}/api/health`)).status).toBe(200);
    proc.kill();
    const errors = await new Response(proc.stderr).text();
    expect(errors).toContain("at setup");
    expect(errors).toContain("later on");
  });

  test("a server that can't start still says so and ends", async () => {
    const proc = run("export default () => {};", { SINK_OIDC_ALLOW_ANY_USER: "false" });
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain("Nobody could sign in");
  });
});
