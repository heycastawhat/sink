import type { Database } from "bun:sqlite";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { secureHeaders } from "hono/secure-headers";
import { COMPRESSIBLE_CONTENT_TYPE_REGEX } from "hono/utils/compress";
import { Auth, authRoutes, requestOrigin, requireAuth, requireFullScope, type AuthEnv } from "./auth";
import type { MiddlewareHandler } from "hono";
import { clipRoutes } from "./routes/clip";
import { noteRoutes } from "./routes/notes";
import { publicShareRoutes, shareRoutes } from "./routes/share";
import { eventRoutes } from "./routes/events";
import { signedInSocket } from "./live";
import { prefRoutes } from "./prefs";
import { adminRoutes } from "./routes/admin";
import { calendarRoutes } from "./routes/calendar";
import { publicPageRoutes, publishRoutes, robotsFor } from "./routes/publish";
import { todoRoutes } from "./todos";
import { pushRoutes, vapidKeys } from "./push";
import { assistantWrites, type Vault } from "./notes";
import { pluginFileType, type PluginHost } from "./plugins";
import { handleMcp, type ApiFetch } from "./mcp";
import { oauthRoutes } from "./oauth";
import { cors } from "hono/cors";
import type { Space, Users } from "./users";
import { Passkeys } from "./passkeys";
import type { Config } from "./config";
import type { Oidc } from "./oidc";

/**
 * Defence in depth for the web app's pages: scripts only from Sink itself (WebAssembly allowed for Excalidraw's
 * font subsetting), no framing. Images in notes may come from anywhere on https, as in Obsidian.
 */
const csp = (connect = "") => [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https:",
  `connect-src 'self'${connect && ` ${connect}`}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** The app itself may also send developer notes to the Errata server (SINK_ERRATA_URL); shared and public pages may not. */
const appShellCsp = (errataUrl?: string): MiddlewareHandler => {
  const shared = csp();
  const app = csp(errataUrl && new URL(errataUrl).origin);
  return async (c, next) => {
    await next();
    if (!c.req.path.startsWith("/api/") && !c.res.headers.has("content-security-policy")) {
      c.res.headers.set("content-security-policy", /^\/(s|public)(\/|\.html$|$)|^\/share\.html$/.test(c.req.path) ? shared : app);
    }
  };
};

/**
 * All an assistant (MCP) or extension token may call under /api. Anything else is refused, so a new route stays closed
 * to them until it's added here. Routes still refuse what depends on the content (publishing, private notes).
 */
const LIMITED_ROUTES: [string, RegExp][] = [
  ["GET", /^\/api\/(notes|notes\/(file|backlinks|mentions|versions|versions\/[^/]+|trash|attachment|attachments|thumbnail)|todos|todos\/count|events)$/],
  ["POST", /^\/api\/(notes|notes\/(move|folders|attachments|trash\/restore)|clip|todos|todos\/(toggle|edit))$/],
  ["PUT", /^\/api\/notes\/file$/],
  ["PATCH", /^\/api\/notes\/meta$/],
  ["DELETE", /^\/api\/notes\/file$/],
];

/**
 * What may be sent compressed: the web app's files, and the API's long lists and notes. Not the change stream, and
 * nothing that hands out a token (sign-in, shares): compressed beside text someone else chose, its length gives it away.
 */
const COMPRESSED = /^\/(?!(api|oauth|mcp|\.well-known|plugins)(\/|$))|^\/api\/(notes|notes\/(file|trash|versions\/[^/]+)|todos)$/;

export function createApp(deps: {
  db: Database;
  vault: Vault;
  plugins?: PluginHost;
  // Without it every sign-in shares `vault` (one account per install, as before accounts).
  users?: Users;
  auth: Auth;
  oidc: Oidc;
  config: Pick<Config, "secureCookies" | "maxUploadBytes" | "webDir" | "publicUrls"> & Partial<Pick<Config, "timeZone" | "trashDays" | "errataUrl">>;
  // Tests only: a host that web clips may reach even though it's a private address.
  clipAllowHost?: string;
}) {
  const { db, vault, plugins, users, auth, oidc, config } = deps;
  const owner: Space = { db, vault };
  const passkeys = users && new Passkeys(db);
  const spaceOf = (subject: string) => users?.for(subject) ?? owner;
  const isOwner = (subject: string) => users?.isOwner(subject) ?? true;
  const vapid = vapidKeys(db);

  // Each account's notes API, built once per vault; requests reach it with the caller's token details.
  const spaceApis = new WeakMap<Space, Hono<AuthEnv>>();
  const spaceApi = (space: Space) => {
    let api = spaceApis.get(space);
    if (api) return api;
    api = new Hono<AuthEnv>().basePath("/api");
    api.use("*", async (c, next) => {
      const vars = c.env as AuthEnv["Variables"];
      c.set("tokenId", vars.tokenId);
      c.set("scope", vars.scope);
      c.set("subject", vars.subject);
      await next();
    });
    api.route("/", noteRoutes(space.vault, config.maxUploadBytes, config.trashDays));
    api.route("/", clipRoutes(space.vault, config.timeZone ?? "UTC", deps.clipAllowHost));
    api.route("/", todoRoutes(space.db, space.vault, config.timeZone ?? "UTC"));
    api.route("/", shareRoutes(space.db, space.vault));
    api.route("/", eventRoutes(space.vault, (id) => auth.active(id)));
    api.route("/", pushRoutes(space.db, vapid.publicKey));
    api.route("/", prefRoutes(space.db));
    api.notFound((c) => c.json({ error: "not found" }, 404));
    api.onError((err, c) => {
      console.error(err);
      return c.json({ error: "internal error" }, 500);
    });
    spaceApis.set(space, api);
    return api;
  };
  const app = new Hono<AuthEnv>();

  // Same-origin resources, except the logo: other sites show it (connector screens in Claude and others).
  const sameOrigin = secureHeaders({ crossOriginResourcePolicy: "same-origin" });
  const shareable = secureHeaders({ crossOriginResourcePolicy: "cross-origin" });
  const LOGO = /^\/(favicon\.(ico|svg)|icon-\d+\.png|icon-maskable-\d+\.png|apple-touch-icon\.png)$/;
  app.use("*", (c, next) => (LOGO.test(c.req.path) ? shareable : sameOrigin)(c, next));

  // Whole replies rather than Hono's compress(): its stream sometimes never finishes for a large file under Bun.
  app.use("*", async (c, next) => {
    await next();
    if (c.req.method !== "GET" || c.res.status !== 200 || !COMPRESSED.test(c.req.path)) return;
    if (!COMPRESSIBLE_CONTENT_TYPE_REGEX.test(c.res.headers.get("content-type") ?? "")) return;
    c.header("vary", "Accept-Encoding", { append: true });
    if (!/\bgzip\b(?!\s*;\s*q=0(\.0*)?\s*(,|$))/i.test(c.req.header("accept-encoding") ?? "")) return;
    const body = await c.res.arrayBuffer();
    const small = body.byteLength < 1024;
    c.res = new Response(small ? body : await promisify(gzip)(body), c.res);
    c.res.headers.delete("content-length");
    if (!small) c.header("content-encoding", "gzip");
  });

  app.get("/api/health", (c) => {
    // Public (container health check), so it says nothing about the notes.
    db.query("SELECT 1").get();
    return c.json({ ok: true });
  });

  app.route("/api/auth", authRoutes(auth, oidc, { secureCookies: config.secureCookies, publicUrls: config.publicUrls, users, passkeys, errata: !!config.errataUrl }));

  const api = new Hono<AuthEnv>();
  api.use("*", requireAuth(auth, config));
  api.use("*", async (c, next) => {
    if (c.get("scope") === "full") return next();
    if (!LIMITED_ROUTES.some(([method, path]) => method === c.req.method && path.test(c.req.path)))
      return c.json({ error: "not allowed with this token" }, 403);
    return assistantWrites.run(true, next);
  });
  if (users) api.route("/", publishRoutes(users));
  if (users && passkeys) api.route("/admin", adminRoutes(users, auth, oidc, passkeys, config.publicUrls));
  // Installed plugins (for clients to load) and each plugin's own routes under /api/plugins/<id>/. Plugins work on
  // the owner's vault, so only the owner gets them.
  api.get("/plugins", (c) => c.json({ plugins: isOwner(c.get("subject")) ? (plugins?.list() ?? []) : [] }));
  if (plugins) {
    api.use("/plugins/*", async (c, next) => (isOwner(c.get("subject")) ? next() : c.json({ error: "not found" }, 404)));
    api.route("/plugins", plugins.routes);
  }
  // Live editing's socket needs the Bun server (the request's env), which the per-account API below doesn't get.
  api.get("/live", (c) => {
    const subject = c.get("subject");
    const tokenId = c.get("tokenId");
    return signedInSocket(c, spaceOf(subject).vault, subject, users?.nameOf(subject) ?? "You", config.publicUrls, () => auth.active(tokenId));
  });
  api.all("*", (c) =>
    spaceApi(spaceOf(c.get("subject"))).fetch(c.req.raw, { tokenId: c.get("tokenId"), scope: c.get("scope"), subject: c.get("subject") }),
  );
  // Obsidian's sync plugin reads the change stream with fetch (EventSource can't send the bearer header) from the
  // app's own origins. Bearer only: no credentials, so a page on one of these can't ride a session cookie.
  // Bun closes a request that sends nothing for 10s (its default idleTimeout), long before the stream's 25s keep-alive,
  // and anything that changes while the client reconnects is missed. The stream is meant to stay open: no idle limit.
  const noIdleLimit: MiddlewareHandler = async (c, next) => {
    (c.env as { timeout?: (req: Request, seconds: number) => void } | undefined)?.timeout?.(c.req.raw, 0);
    await next();
  };
  app.use("/api/events", noIdleLimit);
  app.use("/api/events", cors({ origin: ["app://obsidian.md", "capacitor://localhost", "http://localhost", "https://localhost"], allowHeaders: ["authorization"] }));
  // Shared notes, readable without signing in. Before the signed-in API, which would answer 401.
  app.route("/api/public", publicShareRoutes(() => users?.all() ?? [owner]));
  if (users) app.route("/api/public/pages", publicPageRoutes(users));
  // Calendar apps can't sign in, so the feed's own token in its URL stands in; it opens nothing else.
  app.route("/api/calendar", calendarRoutes(auth, spaceOf, config.timeZone ?? "UTC"));
  app.route("/api", api);

  // A plugin's client script, styles and assets. Signed in like the API: they're the owner's code, not public.
  app.get("/plugins/:id/*", requireAuth(auth, config), requireFullScope, async (c) => {
    if (!isOwner(c.get("subject"))) return c.json({ error: "not found" }, 404);
    let rel: string;
    try {
      rel = decodeURIComponent(c.req.path.split("/").slice(3).join("/"));
    } catch {
      return c.json({ error: "not found" }, 404);
    }
    const file = plugins?.file(c.req.param("id"), rel);
    const type = file && pluginFileType(file);
    if (!file || !type) return c.json({ error: "not found" }, 404);
    // The Android editor loads these from its own origin, through the app (which adds the token).
    return new Response(Bun.file(file), { headers: { "content-type": type, "cache-control": "no-cache" } });
  });

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // MCP for AI assistants. Connectors (claude.ai, ChatGPT, Poke) sign in through OAuth; Claude Code can also
  // take a token from the web's Connect panel as a bearer header. Called cross-origin, so CORS on these.
  const mcpCors = cors({
    origin: "*",
    allowHeaders: ["authorization", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id"],
    exposeHeaders: ["www-authenticate", "mcp-session-id"],
  });
  for (const path of ["/mcp", "/.well-known/*", "/oauth/token", "/oauth/register", "/oauth/revoke"]) app.use(path, mcpCors);
  app.route("/", oauthRoutes(db, auth, config.publicUrls));

  app.all("/mcp", async (c) => {
    // Bearer only (no session cookie), and a 401 that points clients at the OAuth metadata.
    const header = c.req.header("authorization") ?? "";
    const found = header.startsWith("Bearer ") ? auth.check(header.slice(7)) : null;
    if (!found) {
      const origin = config.publicUrls.includes(requestOrigin(c)) ? requestOrigin(c) : config.publicUrls[0];
      return c.json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    const api: ApiFetch = (path, init) =>
      Promise.resolve(app.request(path, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: header } }));
    const origin = config.publicUrls.includes(requestOrigin(c)) ? requestOrigin(c) : config.publicUrls[0]!;
    const tools = isOwner(found.subject) ? (plugins?.tools ?? []) : [];
    const handle = () => handleMcp(c.req.raw, api, config.timeZone ?? "UTC", tools, origin);
    return found.scope === "full" ? handle() : assistantWrites.run(true, handle);
  });

  if (config.webDir) {
    app.use("/*", appShellCsp(config.errataUrl));
    // Pages always check for a new version (else a browser keeps running the old app after a deploy); the
    // hashed files they load never change, so those can be kept for good.
    app.use("/*", async (c, next) => {
      await next();
      if (c.req.path.startsWith("/api/") || c.res.headers.has("cache-control")) return;
      const type = c.res.headers.get("content-type") ?? "";
      // Only a file that's there: a missing one (an older deploy's, or a newer one mid-deploy) may turn up later.
      if (c.req.path.startsWith("/assets/")) c.header("cache-control", c.res.ok ? "public, max-age=31536000, immutable" : "no-cache");
      else if (type.includes("text/html") || c.req.path.endsWith(".webmanifest") || c.req.path === "/sw.js") c.header("cache-control", "no-cache");
    });
    // A shared note's page; it loads the note from /api/public/share/<id>. Not for search engines, and it doesn't
    // tell the sites its links go to where the reader came from.
    app.get("/s/:id", async (c, next) => {
      await next();
      c.header("x-robots-tag", "noindex, nofollow");
      c.header("referrer-policy", "no-referrer");
    });
    app.get("/s/:id", serveStatic({ root: config.webDir, path: "share.html" }));
    // Public pages: /public (the owner's), /public/<handle> and /public/<handle>/<note path>.
    app.on("GET", ["/public", "/public/*"], async (c, next) => {
      await next();
      const robots = users ? await robotsFor(users, c.req.path) : "noindex";
      if (robots) c.header("x-robots-tag", robots);
    });
    app.get("/public", serveStatic({ root: config.webDir, path: "public.html" }));
    app.get("/public/*", serveStatic({ root: config.webDir, path: "public.html" }));
    app.use("/*", serveStatic({ root: config.webDir }));
    // An asset from an older deploy: a 404, not index.html, which would be cached for good under the asset's name.
    app.get("/assets/*", (c) => c.notFound());
    // SPA fallback.
    // `path` is joined to `root`; on its own it's read relative to the working directory, not webDir.
    app.get("*", serveStatic({ root: config.webDir, path: "index.html" }));
  }

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}
