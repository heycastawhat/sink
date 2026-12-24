import type { Database } from "bun:sqlite";

const KEEP_MS = 90 * 864e5;
const running = new WeakMap<Database, Map<string, Promise<unknown>>>();

/**
 * Runs `make` once per client-chosen id. A client that never saw the reply (offline, a dead tab) sends the same id again
 * and gets the first answer, rather than adding the thing twice. Failures aren't kept, so those can be retried.
 */
export async function once<T>(db: Database, id: string | undefined, make: () => Promise<T>): Promise<T> {
  if (!id) return make();
  const prior = db.query<{ response: string }, [string]>("SELECT response FROM sent_once WHERE id = ?").get(id);
  if (prior) return JSON.parse(prior.response);
  if (!running.has(db)) running.set(db, new Map());
  const now = running.get(db)!;
  const going = now.get(id);
  if (going) return going as Promise<T>;
  const run = make().then((made) => {
    db.query("DELETE FROM sent_once WHERE at < ?").run(Date.now() - KEEP_MS);
    db.query("INSERT OR REPLACE INTO sent_once (id, response, at) VALUES (?, ?, ?)").run(id, JSON.stringify(made), Date.now());
    return made;
  });
  now.set(id, run);
  try {
    return await run;
  } finally {
    now.delete(id);
  }
}
