import type { Context } from "hono";
import { Hono } from "hono";
import { extname } from "node:path";
import { z } from "zod";
import type { AuthEnv } from "../auth";
import { switched } from "../switched";
import { liveFor } from "../live";
import { cleanPath, COLORS, isBoard, parseNote, parseSearch, sha256, toFtsQuery, VaultError, type Vault } from "../notes";
import { once } from "../once";
import { ZipWriter } from "../zip";

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const pathQuery = z.object({ path: z.string().min(1).max(1024) });
// keep_version: always keep the text being replaced as a version (restoring an old one shouldn't lose the current).
// expected_subject: the account the client thinks it's signed in as; another tab may have switched since.
const saveBody = z.object({
  expected_subject: z.string().optional(),
  content: z.string(),
  base_hash: z.string().max(64).nullable(),
  keep_version: z.boolean().optional(),
  live: z.object({ guid: z.uuid(), update: z.base64().max(16 * 1024 * 1024) }).optional(),
});
const createBody = z.object({
  expected_subject: z.string().optional(),
  folder: z.string().max(1024).default(""),
  // Cut to a file name's length by the vault. The Android app's conflict copies are titled with the whole old name.
  title: z.string().trim().max(1000).default(""),
  content: z.string().default(""),
  // For a note written offline: makes one note however often it's sent.
  client_id: z.string().max(100).optional(),
});
const linkMentionBody = z.object({
  path: z.string().min(1).max(1024),
  target: z.string().min(1).max(1024),
  start: z.number().int().min(0),
  text: z.string().min(1).max(500),
  base_hash: z.string().max(64),
});
const fileQuery = pathQuery.extend({ base_hash: z.string().max(64).optional() });
const moveBody = z.object({ from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) });
const listQuery = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(40),
});

/** A vault file as a response that can't run anything, whatever it is (an .svg or .html could, on this origin). */
export async function attachmentResponse(vault: Vault, path: string): Promise<Response> {
  const bytes = await vault.readFile(path);
  const type = TYPES[extname(path).toLowerCase()];
  // Browsers won't open a PDF in their viewer under `sandbox`; the viewer runs no script of the file's on this origin.
  const sandbox = type === "application/pdf" ? "" : "sandbox; ";
  return new Response(bytes, {
    headers: {
      "content-type": type ?? "application/octet-stream",
      "content-security-policy": `${sandbox}default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=300",
      // Named, so a PDF's viewer tab and download carry its name rather than "attachment".
      "content-disposition": `${type ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.split("/").pop()!)}`,
    },
  });
}

export function noteRoutes(vault: Vault, maxUploadBytes: number, trashDays = 0) {
  /**
   * Whether an assistant's save would put a note on the public page that isn't there already (`publish: true`
   * frontmatter), or open a published one to search engines (`searchable: true`).
   */
  const publishes = async (c: Context<AuthEnv>, path: string | null, content: string) => {
    if (c.get("scope") === "full") return false;
    const next = parseNote(path ?? "new.md", content);
    if (!next.publish && !next.searchable) return false;
    const was = path ? await vault.read(path).catch(() => null) : null;
    return (next.publish && !was?.publish) || (next.searchable && !was?.searchable);
  };
  const app = new Hono<AuthEnv>();
  /**
   * Vault errors become their status; the 409 on a stale save carries the file as it is now. One about `note` (a path)
   * says where it is now if it moved.
   */
  const run = async (c: Context<AuthEnv>, fn: () => Promise<Response>, note?: string) => {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      const moved = note && !err.current && (await vault.movedTo(note));
      return c.json({ error: err.message, ...(err.current && { current: err.current }), ...(moved && { moved_to: moved }) }, err.status);
    }
  };

  app.get("/notes", async (c) => {
    const parsed = listQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid query" }, 400);
    const { q, limit } = parsed.data;
    if (c.req.query("brief") === "true") return c.json({ notes: vault.manifest() });
    if (!q?.trim()) return run(c, async () => c.json({ ...vault.list(), files: await vault.documents() }));
    // `in:Folder`, `#tag` and `is:todo` narrow the words; with only those, it's every note that passes (as MCP's search_notes gets too).
    const { text, filters } = parseSearch(q);
    const fts = toFtsQuery(text);
    // `files`: PDFs in folders whose text matches, apart from the notes since clients show them differently.
    if (!fts && filters) {
      return run(c, async () => c.json({ items: vault.list(filters).notes.slice(0, limit), files: (await vault.documents()).filter((d) => vault.documentMatches(d.path, filters)).slice(0, limit) }));
    }
    return c.json({
      items: fts ? vault.search(fts, limit, filters ?? undefined) : [],
      files: fts ? vault.searchDocuments(fts, limit, filters ?? undefined) : [],
    });
  });

  app.post("/notes/scan", (c) => run(c, async () => c.json(await vault.scan())));

  app.get("/notes/file", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      return c.json(await vault.read(q.data.path));
    }, c.req.query("path")),
  );

  // Version history: the list, and one version's text. Restoring is a normal save of that text.
  app.get("/notes/versions", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      return c.json({ items: vault.versions(q.data.path) });
    }),
  );

  app.get("/notes/versions/:id", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      const id = Number(c.req.param("id"));
      if (!q.success || !Number.isInteger(id)) return c.json({ error: "invalid request" }, 400);
      return c.json(vault.version(q.data.path, id));
    }),
  );

  // Notes that link to this one.
  app.get("/notes/backlinks", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      return c.json({ items: vault.backlinks(q.data.path) });
    }),
  );

  // Notes that name this one without linking, and turning one such mention into a link (a save of the mentioning
  // note, so it needs the hash `mentions` returned).
  app.get("/notes/mentions", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      return c.json({ items: await vault.mentions(q.data.path) });
    }),
  );

  app.post("/notes/mentions/link", (c) =>
    run(c, async () => {
      const body = linkMentionBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid request" }, 400);
      const { path, target, start, text, base_hash } = body.data;
      return c.json(await vault.linkMention(path, target, start, text, base_hash));
    }),
  );

  app.put("/notes/file", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      const body = saveBody.safeParse(await c.req.json().catch(() => null));
      if (!q.success || !body.success) return c.json({ error: "invalid request" }, 400);
      const refused = switched(c, body.data.expected_subject);
      if (refused) return refused;
      if (await publishes(c, q.data.path, body.data.content)) return c.json({ error: "not allowed with this token" }, 403);
      const { content, base_hash, keep_version, live } = body.data;
      if (live) {
        if (c.get("scope") !== "full") return c.json({ error: "not allowed with this token" }, 403);
        if (!base_hash || isBoard(q.data.path)) return c.json({ error: "invalid live save" }, 400);
        const path = cleanPath(q.data.path, "note");
        const room = await liveFor(vault).open(path).catch((err: unknown) => {
          if (err instanceof VaultError && err.status === 404) throw new VaultError(409, "note was deleted");
          throw err;
        });
        return c.json(await room.saveFallback(path, content, base_hash, live.guid, Buffer.from(live.update, "base64"), keep_version));
      }
      return c.json(await vault.write(q.data.path, content, base_hash, { keepVersion: keep_version }));
    }, c.req.query("path")),
  );

  // Keep-style pin and colour; stored as frontmatter so the file stays the truth.
  app.patch("/notes/meta", (c) =>
    run(c, async () => {
      const q = pathQuery.safeParse(c.req.query());
      const body = z
        .object({
          expected_subject: z.string().optional(),
          pinned: z.boolean().optional(),
          publish: z.boolean().optional(),
          searchable: z.boolean().optional(),
          private: z.boolean().optional(),
          color: z.enum(COLORS as [string, ...string[]]).nullable().optional(),
        })
        .safeParse(await c.req.json().catch(() => null));
      if (!q.success || !body.success) return c.json({ error: "invalid request" }, 400);
      const { expected_subject, ...changes } = body.data;
      const refused = switched(c, expected_subject);
      if (refused) return refused;
      // Publishing is sharing with everyone: not for assistants' tokens, as sharing isn't. Nor is choosing what they see.
      if (c.get("scope") !== "full" && (body.data.publish !== undefined || body.data.searchable !== undefined || body.data.private !== undefined))
        return c.json({ error: "not allowed with this token" }, 403);
      return c.json(await vault.setMeta(q.data.path, changes));
    }, c.req.query("path")),
  );

  app.post("/notes", (c) =>
    run(c, async () => {
      const body = createBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid body" }, 400);
      const { folder, title, content, client_id, expected_subject } = body.data;
      const refused = switched(c, expected_subject);
      if (refused) return refused;
      if (await publishes(c, null, content)) return c.json({ error: "not allowed with this token" }, 403);
      const create = () => vault.create(folder, title, content);
      const id = client_id && `note:${c.get("scope")}:${client_id}`;
      const made = await once(vault.db, id, create);
      const hash = sha256(content);
      if (!id || made.hash === hash) return c.json(made, 201);
      // An earlier try got through and there's been more typing since. The reply has what the note holds, to save over;
      // if that has changed elsewhere, this text gets a note of its own.
      const now = await vault.read(made.path).catch(() => null);
      return c.json(now && [made.hash, hash].includes(now.hash) ? now : await once(vault.db, `${id}:${hash}`, create), 201);
    }),
  );

  // A copy beside the note, opened by the apps straight after.
  app.post("/notes/duplicate", (c) =>
    run(c, async () => {
      const body = pathQuery.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid body" }, 400);
      return c.json(await vault.duplicate(body.data.path), 201);
    }),
  );

  app.post("/notes/move", (c) =>
    run(c, async () => {
      const body = moveBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid body" }, 400);
      await vault.move(body.data.from, body.data.to);
      return c.json({ ok: true, path: cleanPath(body.data.to, body.data.to.toLowerCase().endsWith(".md") ? "note" : "folder") });
    }),
  );

  // Notes and folders alike go to .trash/.
  app.delete("/notes/file", (c) =>
    run(c, async () => {
      const q = fileQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      return c.json({ ok: true, ...(await vault.trash(q.data.path, q.data.base_hash)) });
    }),
  );

  // The trash: list it, put a note back, delete one for good, or empty it.
  // `days`: how long Sink keeps what it trashed (0: until emptied).
  app.get("/notes/trash", (c) => run(c, async () => c.json({ items: await vault.listTrash(), days: Math.max(0, trashDays) })));

  app.post("/notes/trash/restore", (c) =>
    run(c, async () => {
      const body = pathQuery.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid body" }, 400);
      return c.json(await vault.restore(body.data.path));
    }),
  );

  // Gone for good, so not for AI assistants' tokens: they can trash and restore, but only you empty the trash.
  app.delete("/notes/trash", (c) =>
    run(c, async () => {
      if (c.get("scope") !== "full") return c.json({ error: "not allowed with this token" }, 403);
      if (c.req.query("all") === "true") await vault.emptyTrash();
      else {
        const q = pathQuery.safeParse(c.req.query());
        if (!q.success) return c.json({ error: "invalid query" }, 400);
        await vault.deleteForever(q.data.path);
      }
      return c.json({ ok: true });
    }),
  );

  app.post("/notes/folders", (c) =>
    run(c, async () => {
      const body = pathQuery.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid body" }, 400);
      return c.json({ path: await vault.createFolder(body.data.path) }, 201);
    }),
  );

  // Images and files notes point at, by vault path or by the bare name a `![[embed]]` uses.
  app.get("/notes/attachment", (c) =>
    run(c, async () => {
      const [byPath, name] = [c.req.query("path"), c.req.query("name")];
      const path = byPath ? vault.resolveFile(byPath, { exact: true }) : name ? vault.resolveFile(name) : null;
      if (!path) return c.json({ error: "not found" }, 404);
      return attachmentResponse(vault, path);
    }),
  );

  // A PDF's first page for its card. Versioned by the client (`v`), so it can be kept.
  app.get("/notes/thumbnail", (c) =>
    run(c, async () => {
      const bytes = await vault.thumbnail(c.req.query("path") ?? "");
      if (!bytes) return c.json({ error: "no preview" }, 404);
      return new Response(bytes, { headers: { "content-type": "image/jpeg", "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" } });
    }),
  );

  // `unreadable=list`: from a client that leaves alone what's named there, rather than take it for deleted.
  app.get("/notes/attachments", (c) =>
    run(c, async () => {
      const unreadable = c.req.query("unreadable") === "list" && c.get("scope") === "full" ? [] : undefined;
      return c.json({ items: await vault.attachments(unreadable), unreadable });
    }),
  );

  // Save a file at a path, like a note save: `base_hash` is what the client last saw (none: it must not exist yet).
  // It can replace a file, so not for assistants' tokens (they can still add new ones through POST).
  app.put("/notes/attachment", (c) =>
    run(c, async () => {
      if (c.get("scope") !== "full") return c.json({ error: "not allowed with this token" }, 403);
      const q = fileQuery.safeParse(c.req.query());
      if (!q.success) return c.json({ error: "invalid query" }, 400);
      if (Number(c.req.header("content-length") ?? 0) > maxUploadBytes) return c.json({ error: "too large" }, 413);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      if (bytes.length > maxUploadBytes) return c.json({ error: "too large" }, 413);
      return c.json(await vault.writeFile(q.data.path, bytes, q.data.base_hash || null));
    }),
  );

  // Everything in the vault as a zip (Settings → Download all notes). Not for assistants' tokens.
  app.get("/notes/export", (c) =>
    run(c, async () => {
      if (c.get("scope") !== "full") return c.json({ error: "not allowed with this token" }, 403);
      const zip = new ZipWriter();
      const unreadable: string[] = [];
      for await (const f of vault.allFiles(unreadable)) zip.add(f.path, f.data, f.mtime);
      if (unreadable.length)
        zip.add("Missing from this export.txt", Buffer.from(`Sink isn't allowed to read these files or folders, so they aren't in this export:\n\n${unreadable.join("\n")}\n`));
      const day = new Date().toISOString().slice(0, 10);
      return new Response(zip.finish(), {
        headers: {
          "content-type": "application/zip",
          "content-disposition": `attachment; filename="sink-notes-${day}.zip"`,
          "cache-control": "no-store",
        },
      });
    }),
  );

  app.post("/notes/attachments", (c) =>
    run(c, async () => {
      if (Number(c.req.header("content-length") ?? 0) > maxUploadBytes) return c.json({ error: "too large" }, 413);
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof File)) return c.json({ error: "need a file" }, 400);
      if (file.size > maxUploadBytes) return c.json({ error: "too large" }, 413);
      // `folder`: file it there (a PDF dropped into a folder) rather than in attachments/.
      const folder = form?.get("folder");
      const path = await vault.saveAttachment(file.name || "file", new Uint8Array(await file.arrayBuffer()), typeof folder === "string" ? folder : undefined);
      return c.json({ path, embed: `![[${path.split("/").pop()}]]` }, 201);
    }),
  );

  return app;
}
