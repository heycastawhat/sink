import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AuthEnv } from "../auth";
import type { Vault, VaultEvent } from "../notes";

/**
 * Live changes for open apps (Server-Sent Events): each note or todo event as it happens, from Sink or from a scan
 * that found an outside edit. Clients refresh what they show; nothing in an event is needed to stay correct, so a
 * dropped connection only means waiting for the next poll. A comment every 25s keeps proxies (Cloudflare's tunnel
 * closes idle ones after 100s) from cutting it. Renames are the exception: an app with the note open can't tell one
 * from a deletion, so a browser that comes back (with the id of the last event it got) is told the ones it missed.
 */
export function eventRoutes(vault: Vault, active: (tokenId: string) => boolean, keepAliveMs = 25_000) {
  const app = new Hono<AuthEnv>();
  let id = Date.now(); // counts on from the last run's after a restart
  const moves: { id: number; e: VaultEvent }[] = [];
  vault.events.on("event", (e: VaultEvent) => {
    id = Math.max(id + 1, Date.now());
    if (e.type === "note.moved" && moves.push({ id, e }) > 1000) moves.shift();
  });
  app.get("/events", (c) => {
    c.header("cache-control", "no-store");
    c.header("x-accel-buffering", "no");
    return streamSSE(c, async (stream) => {
      const limited = c.get("scope") !== "full";
      let open = true;
      const send = (e: VaultEvent, at = id) => {
        if (!active(c.get("tokenId"))) {
          open = false;
          vault.events.off("event", listen);
          return void stream.close();
        }
        if (e.private && limited) return;
        const { source: _source, private: _private, ...data } = e as VaultEvent & { text?: string };
        void stream.writeSSE({ event: "change", data: JSON.stringify(data), id: String(at) });
      };
      const listen = (e: VaultEvent) => send(e);
      vault.events.on("event", listen);
      stream.onAbort(() => {
        open = false;
      });
      const last = Number(c.req.header("last-event-id") || c.req.query("since") || Infinity);
      // Not to a limited token: a note may have been made private since. Only signed-in apps have a note open anyway.
      if (!limited) for (const m of moves) if (m.id > last) send(m.e, m.id);
      await stream.writeSSE({ event: "ready", data: "{}", id: String(id) });
      try {
        while (open && active(c.get("tokenId"))) {
          await stream.sleep(keepAliveMs);
          if (open) await stream.write(": ping\n\n");
        }
      } finally {
        vault.events.off("event", listen);
      }
    });
  });
  return app;
}
