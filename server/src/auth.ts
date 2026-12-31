import type { Database } from "bun:sqlite";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { Hono } from "hono";
import { z } from "zod";
import { newId, now } from "./db";
import type { Oidc } from "./oidc";
import type { Users } from "./users";
import { passkeyRoutes, type Passkeys, type SignedIn } from "./passkeys";
import { clientIp, rateLimit } from "./ratelimit";

export const SESSION_COOKIE = "sink_session";
// A web session ends this long after it was last used, in the browser and here, so a stolen cookie doesn't work for ever.
export const SESSION_TTL_MS = 90 * 24 * 60 * 60_000;
const SESSION_RENEW_MS = 24 * 60 * 60_000;

// Pending logins: OIDC round-trips (state) and app hand-back codes (Android, Obsidian) both expire quickly.
const PENDING_TTL_MS = 10 * 60 * 1000;
const HANDBACK_TTL_MS = 2 * 60 * 1000;
// Long enough to find your phone and open the app.
const QR_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 500;
export const ANDROID_REDIRECT = "nz.joshp.sink://auth";
export const OBSIDIAN_REDIRECT = "obsidian://sink-auth";

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function randomString(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

export function s256(verifier: string): string {
  return new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
}

export class Auth {
  constructor(private db: Database) {}

  /** A random id for this server, the same whatever address it's reached on and across restarts. */
  get serverId(): string {
    return this.db.query<{ id: string }, []>("SELECT id FROM server").get()!.id;
  }

  /** A new token; with `ttlMs` it stops working after that long (OAuth access tokens, web sessions), else it lasts until revoked. */
  issueToken(deviceName: string, subject: string, scope: Scope = "full", ttlMs?: number): string {
    const token = "sink_" + randomString();
    this.db
      .query("INSERT INTO tokens (id, name, token_hash, created_at, subject, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(newId(), deviceName, sha256(token), now(), subject, scope, ttlMs ? now() + ttlMs : null);
    return token;
  }

  /**
   * The token's id, scope and account, or null if it isn't one of ours. Calendar-feed tokens never match: they sit in a
   * URL that calendar apps and proxies keep, so they must not work anywhere else (API, MCP, OAuth).
   */
  check(token: string): { id: string; scope: Scope; subject: string; expires_at: number | null } | null {
    const row = this.db
      .query<{ id: string; scope: Scope; subject: string; last_used_at: number | null; expires_at: number | null }, [string, number]>(
        "SELECT id, scope, COALESCE(subject, '') AS subject, last_used_at, expires_at FROM tokens WHERE token_hash = ? AND scope != 'calendar' AND (expires_at IS NULL OR expires_at > ?)",
      )
      .get(sha256(token), now());
    if (!row) return null;
    this.used(row);
    return row;
  }

  /** Gives a web session its full time again. False if it has been revoked. */
  renewSession(tokenId: string): boolean {
    return this.db.query("UPDATE tokens SET expires_at = ? WHERE id = ? AND scope = 'full'").run(now() + SESSION_TTL_MS, tokenId).changes > 0;
  }

  /** For Settings, which shows it to the minute: written on every request, each would wait for the disk. */
  private used(row: { id: string; last_used_at: number | null }) {
    if (Math.abs(now() - (row.last_used_at ?? 0)) >= 60_000) this.db.query("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(now(), row.id);
  }

  /** The account behind a calendar-feed token, or null. One feed link per account: a new one replaces the old. */
  calendarSubject(token: string): string | null {
    const row = this.db
      .query<{ id: string; subject: string; last_used_at: number | null }, [string]>("SELECT id, COALESCE(subject, '') AS subject, last_used_at FROM tokens WHERE token_hash = ? AND scope = 'calendar'")
      .get(sha256(token));
    if (!row) return null;
    this.used(row);
    return row.subject;
  }

  issueCalendarToken(subject: string): string {
    this.db.query("DELETE FROM tokens WHERE subject = ? AND scope = 'calendar'").run(subject);
    return this.issueToken("Calendar feed", subject, "calendar");
  }

  /** Whether a token still works, for connections that outlive the request that opened them. */
  active(tokenId: string): boolean {
    return !!this.db.query("SELECT 1 FROM tokens WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)").get(tokenId, now());
  }

  verify(token: string): string | null {
    return this.check(token)?.id ?? null;
  }

  subjectOf(tokenId: string): string | null {
    return this.db.query<{ subject: string | null }, [string]>("SELECT subject FROM tokens WHERE id = ?").get(tokenId)?.subject ?? null;
  }

  revoke(tokenId: string, subject?: string) {
    if (subject === undefined) this.db.query("DELETE FROM tokens WHERE id = ?").run(tokenId);
    else this.db.query("DELETE FROM tokens WHERE id = ? AND subject = ?").run(tokenId, subject);
  }

  // When each account was last signed out everywhere, so one-time codes made before then (a QR code, an app's
  // hand-back, an OAuth code) can't sign a removed person back in. Those codes live in memory too.
  private signedOut = new Map<string, number>();

  /** Signs an account out everywhere. */
  revokeAll(subject: string) {
    this.db.query("DELETE FROM tokens WHERE subject = ?").run(subject);
    this.signedOut.set(subject, now());
  }

  /** Whether a code made at `created` for this account predates its last sign-out everywhere. */
  signedOutSince(subject: string, created: number): boolean {
    return (this.signedOut.get(subject) ?? -Infinity) >= created;
  }

  /** A token's id even if it has expired (to revoke what it belongs to); never a calendar feed's. */
  idOf(token: string): string | null {
    return (
      this.db
        .query<{ id: string }, [string]>("SELECT id FROM tokens WHERE token_hash = ? AND scope != 'calendar'")
        .get(sha256(token))?.id ?? null
    );
  }

  /** Without ended web sessions. A connector's expired access token stays: its refresh token may still work. */
  listTokens(subject: string) {
    return this.db
      .query(
        "SELECT id, name, subject, scope, created_at, last_used_at FROM tokens WHERE subject = ? AND (scope != 'full' OR expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC",
      )
      .all(subject, now());
  }
}

export type Scope = "full" | "mcp" | "calendar" | "extension";
export type AuthEnv = { Variables: { tokenId: string; scope: Scope; subject: string } };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type CookieOptions = { secureCookies: boolean; publicUrls: string[] };

/** The address the browser used if it's a listed one, else the main one: never an arbitrary Host header. */
function listedOrigin(c: Context, publicUrls: string[]): string {
  const origin = requestOrigin(c);
  return publicUrls.includes(origin) ? origin : publicUrls[0]!;
}

function setSessionCookie(c: Context, token: string, opts: CookieOptions, origin = listedOrigin(c, opts.publicUrls)) {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: opts.secureCookies || origin.startsWith("https://"),
    // Lax so the cookie survives the redirect back from the sign-in provider.
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

/**
 * Bearer token or the web session cookie. A cookie-carrying request that changes something must come from Sink's own
 * page: SameSite=Lax still lets sibling subdomains (same site, different origin) post as the user.
 */
export function requireAuth(auth: Auth, opts: CookieOptions): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization");
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
    const token = bearer ?? getCookie(c, SESSION_COOKIE);
    const found = token ? auth.check(token) : null;
    if (!found) return c.json({ error: "unauthorized" }, 401);
    if (!bearer && !SAFE_METHODS.has(c.req.method)) {
      const origin = c.req.header("origin");
      const sameOrigin = c.req.header("sec-fetch-site") === "same-origin";
      if (!sameOrigin && !(origin && opts.publicUrls.includes(origin))) return c.json({ error: "cross-origin request refused" }, 403);
    }
    c.set("tokenId", found.id);
    c.set("scope", found.scope);
    c.set("subject", found.subject);
    await next();
    // At most once a day, as each renewal waits for the disk. Not on a WebSocket's reply, which may not carry the cookie.
    if (bearer || found.scope !== "full" || c.req.header("upgrade")) return;
    if (found.expires_at !== null && found.expires_at - now() > SESSION_TTL_MS - SESSION_RENEW_MS) return;
    // The request itself may have signed this session out.
    if (auth.renewSession(found.id)) setSessionCookie(c, token!, opts);
  };
}

/** Routes an assistant (MCP) token may not use. */
export const requireFullScope: MiddlewareHandler<AuthEnv> = async (c, next) => {
  if (c.get("scope") !== "full") return c.json({ error: "not allowed with this token" }, 403);
  await next();
};

/** The origin the browser used, honouring the Cloudflare tunnel's forwarded headers. */
export function requestOrigin(c: Context): string {
  const url = new URL(c.req.url);
  const proto = c.req.header("x-forwarded-proto") ?? url.protocol.replace(":", "");
  const host = c.req.header("x-forwarded-host") ?? c.req.header("host") ?? url.host;
  return `${proto}://${host}`;
}

type Pending = {
  verifier: string;
  nonce: string;
  origin: string;
  client: SignedIn["client"];
  device: string;
  appChallenge?: string;
  // Web: same-origin path to land on after signing in (e.g. back to an OAuth consent page).
  next?: string;
  created: number;
};

type Handback = { challenge: string; device: string; subject: string; scope: Scope; created: number };

const startQuery = z.object({
  client: z.enum(["web", "android", "obsidian", "extension"]).default("web"),
  device: z.string().max(100).optional(),
  // Apps: S256 of a verifier only the app holds, so an intercepted hand-back code is useless.
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  // A local path only: "/x", never "//host" or "/\host", so it can't become an open redirect.
  next: z.string().max(8000).regex(/^\/(?![\/\\])/).optional(),
  // Already sent here from an address that isn't listed.
  listed: z.literal("1").optional(),
});

const exchangeBody = z.object({
  code: z.string().min(20).max(100),
  verifier: z.string().min(43).max(128),
});

const qrBody = z.object({
  code: z.string().min(20).max(100),
  device: z.string().trim().min(1).max(100),
  // A phone's browser that opened the QR code's link wants a session cookie, not a token.
  cookie: z.boolean().default(false),
});

export function authRoutes(auth: Auth, oidc: Oidc, opts: { secureCookies: boolean; publicUrls: string[]; users?: Users; passkeys?: Passkeys; errata?: boolean }) {
  const app = new Hono<AuthEnv>();
  const pending = new Map<string, Pending>();
  const handbacks = new Map<string, Handback>();
  const qrs = new Map<string, { subject: string; created: number }>();

  const sweep = () => {
    const t = now();
    for (const [k, v] of pending) if (t - v.created > PENDING_TTL_MS) pending.delete(k);
    for (const [k, v] of handbacks) if (t - v.created > HANDBACK_TTL_MS) handbacks.delete(k);
    for (const [k, v] of qrs) if (t - v.created > QR_TTL_MS) qrs.delete(k);
    // Anyone can start a login; a flood of them drops the oldest instead of growing without end.
    for (const map of [pending, handbacks, qrs] as Map<string, unknown>[]) {
      while (map.size > MAX_PENDING) map.delete(map.keys().next().value!);
    }
  };
  const authed = requireAuth(auth, opts);

  const allowedOrigin = (c: Context) => listedOrigin(c, opts.publicUrls);

  /**
   * Signs `subject` in: a session cookie for the web, or a one-time code handed back to an app. The browser extension's
   * comes back to a page on this server, which the extension watches for: its own redirect URL would depend on its ID.
   */
  const finish = (c: Context, to: SignedIn & { origin?: string }, subject: string) => {
    if (to.client !== "web") {
      const handback = randomString();
      // The extension's token only reaches notes and todos, as an assistant's does.
      const scope = to.client === "extension" ? "extension" : "full";
      handbacks.set(handback, { challenge: to.challenge!, device: to.device, subject, scope, created: now() });
      const back = { android: ANDROID_REDIRECT, obsidian: OBSIDIAN_REDIRECT, extension: `${to.origin ?? allowedOrigin(c)}/api/auth/extension` }[to.client];
      return `${back}?code=${handback}`;
    }
    const origin = to.origin ?? allowedOrigin(c);
    setSession(c, origin, to.device, subject);
    return `${origin}${to.next ?? "/"}`;
  };

  const setSession = (c: Context, origin: string, device: string, subject: string) =>
    setSessionCookie(c, auth.issueToken(device, subject, "full", SESSION_TTL_MS), opts, origin);

  if (opts.users && opts.passkeys) {
    app.route("/passkey", passkeyRoutes({ passkeys: opts.passkeys, users: opts.users, oidc, publicUrls: opts.publicUrls, finish }));
  }

  /**
   * Marks the browser that started a web sign-in, so a finished one can't be handed to somebody else, who'd be signed
   * in to the wrong account and write their notes there. One cookie each, so sign-ins in several tabs don't clash.
   * The apps don't need it: their hand-back code only works with the verifier the app that started kept.
   */
  const startedCookie = (state: string) => `sink_signin_${state}`;

  // Anyone can start a login; a cap per caller keeps one client from crowding out real sign-ins.
  const logins = rateLimit(30, 10 * 60_000);

  app.get("/oidc/start", async (c) => {
    const q = startQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "invalid query" }, 400);
    if (q.data.client !== "web" && !q.data.challenge) return c.json({ error: "missing challenge" }, 400);
    // Sign-in comes back to a listed address, so it starts there too, where its cookie will be seen. Only once: behind
    // a proxy that doesn't pass on the scheme or host, the listed address itself looks unlisted.
    if (q.data.client === "web" && !q.data.listed && !opts.publicUrls.includes(requestOrigin(c))) {
      return c.redirect(`${opts.publicUrls[0]}/api/auth/oidc/start?${new URLSearchParams({ ...c.req.query(), listed: "1" })}`, 302);
    }
    if (!logins(clientIp(c))) return c.text("Too many sign-in attempts. Try again in a few minutes.", 429);
    sweep();

    const state = randomString();
    const entry: Pending = {
      verifier: randomString(48),
      nonce: randomString(),
      origin: allowedOrigin(c),
      client: q.data.client,
      device: q.data.device ?? { web: "Web", android: "Android", obsidian: "Obsidian", extension: "Browser extension" }[q.data.client],
      appChallenge: q.data.challenge,
      next: q.data.next,
      created: now(),
    };
    pending.set(state, entry);
    const url = await oidc.authorizeUrl({
      redirectUri: `${entry.origin}/api/auth/oidc/callback`,
      state,
      nonce: entry.nonce,
      challenge: s256(entry.verifier),
    });
    if (entry.client === "web") {
      setCookie(c, startedCookie(state), "1", {
        httpOnly: true,
        secure: opts.secureCookies || entry.origin.startsWith("https://"),
        sameSite: "Lax",
        path: "/api/auth/oidc",
        maxAge: PENDING_TTL_MS / 1000,
      });
    }
    return c.redirect(url, 302);
  });

  app.get("/oidc/callback", async (c) => {
    const state = c.req.query("state") ?? "";
    const entry = pending.get(state);
    pending.delete(state);
    const fail = (msg: string, status: 400 | 403 | 502 = 400) =>
      c.html(`<!doctype html><meta name=viewport content="width=device-width"><title>Sink</title>
<body style="font-family:system-ui;padding:32px"><h2>Couldn't sign in</h2><p>${msg}</p><p><a href="/">Back</a></p>`, status);

    if (!entry || now() - entry.created > PENDING_TTL_MS) return fail("That sign-in link expired. Try again.");
    if (entry.client === "web" && !getCookie(c, startedCookie(state))) {
      // Usually someone who opened the provider's emailed link in another browser: signing in from here is one click.
      const again = `/api/auth/oidc/start?${new URLSearchParams({ client: "web", ...(entry.next && { next: entry.next }) })}`;
      return fail(`This sign-in was started in another browser. <a href="${Bun.escapeHTML(again)}">Sign in here</a>`);
    }
    const error = c.req.query("error");
    if (error) return fail(`The sign-in provider said: ${Bun.escapeHTML(c.req.query("error_description") ?? error)}`, 403);
    const code = c.req.query("code");
    if (!code) return fail("No code in the response.");

    let identity;
    try {
      identity = await oidc.exchange({
        code,
        redirectUri: `${entry.origin}/api/auth/oidc/callback`,
        verifier: entry.verifier,
        nonce: entry.nonce,
      });
    } catch (err) {
      console.warn(`[auth] oidc exchange failed: ${(err as Error).message}`);
      return fail("The sign-in provider didn't accept the login.", 502);
    }
    if (!oidc.allowed(identity, opts.users?.allowed())) {
      console.warn(`[auth] rejected ${identity.username ?? identity.sub}`);
      return fail("This account isn't allowed to use Sink.", 403);
    }
    opts.users?.seen(identity);

    return c.redirect(finish(c, { ...entry, challenge: entry.appChallenge }, identity.sub), 302);
  });

  // The apps swap the one-time hand-back code (plus its PKCE verifier) for a device token.
  app.post("/oidc/exchange", async (c) => {
    sweep();
    const body = exchangeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const entry = handbacks.get(body.data.code);
    handbacks.delete(body.data.code);
    if (!entry || s256(body.data.verifier) !== entry.challenge || auth.signedOutSince(entry.subject, entry.created)) {
      return c.json({ error: "invalid or expired code" }, 400);
    }
    return c.json({ ok: true, token: auth.issueToken(entry.device, entry.subject, entry.scope) });
  });

  // Where the extension's sign-in lands. The extension reads the code from the address and closes the tab.
  app.get("/extension", (c) =>
    c.html(`<!doctype html><meta name=viewport content="width=device-width"><title>Sink</title>
<body style="font-family:system-ui;padding:32px"><h2>Signed in</h2><p>You can close this tab and go back to the Sink extension.</p>`),
  );

  // Signing a phone in from a browser that's already signed in: a one-time link shown as a QR code. The Sink app
  // scans it and swaps the code for a token; a phone's camera opens it in the browser, which gets a session instead.
  app.post("/qr", authed, requireFullScope, (c) => {
    sweep();
    const code = randomString();
    qrs.set(code, { subject: c.get("subject"), created: now() });
    return c.json({ url: `${allowedOrigin(c)}/?login=${code}`, expiresIn: QR_TTL_MS }, 201);
  });

  app.post("/qr/exchange", async (c) => {
    sweep();
    const body = qrBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const entry = qrs.get(body.data.code);
    qrs.delete(body.data.code);
    if (!entry || auth.signedOutSince(entry.subject, entry.created)) return c.json({ error: "That code expired or was already used. Make a new one." }, 400);
    if (!body.data.cookie) return c.json({ ok: true, token: auth.issueToken(body.data.device, entry.subject) });
    setSession(c, allowedOrigin(c), body.data.device, entry.subject);
    return c.json({ ok: true });
  });

  app.post("/logout", authed, (c) => {
    auth.revoke(c.get("tokenId"));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // Before sign-in: what the login button should say.
  // passkeys: whether to offer passkey sign-in (only once someone has one).
  app.get("/info", (c) => c.json({ provider: oidc.name, passkeys: !!opts.passkeys?.any() }));

  // admin: the owner, who manages who else may sign in.
  app.get("/me", authed, (c) =>
    c.json({
      ok: true,
      server: auth.serverId,
      tokenId: c.get("tokenId"),
      subject: c.get("subject"),
      admin: c.get("scope") === "full" && (opts.users?.isOwner(c.get("subject")) ?? false),
      // Whether the web app is allowed to reach an Errata server, for Settings → Developer.
      errata: opts.errata ?? false,
    }),
  );

  app.get("/tokens", authed, requireFullScope, (c) => c.json({ tokens: auth.listTokens(c.get("subject")) }));

  // Named tokens for other clients (an MCP client like Claude Code); same account as the caller.
  // Tokens made here are for MCP clients like Claude Code, so they get the assistant scope.
  app.post("/tokens", authed, requireFullScope, async (c) => {
    const parsed = z.object({ name: z.string().trim().min(1).max(60) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid body" }, 400);
    return c.json({ token: auth.issueToken(parsed.data.name, c.get("subject"), "mcp") }, 201);
  });

  // A private link for calendar apps (Google, Apple), which can't send headers: the token in the URL only reads the feed.
  app.post("/calendar", authed, requireFullScope, (c) => c.json({ token: auth.issueCalendarToken(c.get("subject")) }, 201));

  app.delete("/tokens/:id", authed, requireFullScope, (c) => {
    auth.revoke(c.req.param("id"), c.get("subject"));
    return c.json({ ok: true });
  });

  return app;
}
