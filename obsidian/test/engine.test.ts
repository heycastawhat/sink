import { beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OfflineError, SinkApi } from "../src/api";
import { emptyState, SyncEngine, trackFolderRename, trackRename } from "../src/engine";
import { bridge, device, DirLocal, server, type Server } from "./helpers";

let s: Server;
beforeEach(() => {
  s = server();
});

const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

describe("syncing a vault with a real Sink server", () => {
  test("a note written here reaches the server, and one written there reaches here", async () => {
    const d = device(s);
    d.local.edit("Ideas/Boats.md", "# Boats\nsail");
    await s.edit("Garden.md", "# Garden\nsoil");
    const r = await d.sync({ scan: true });
    expect(r).toMatchObject({ pushed: 1, pulled: 1, errors: [], conflicts: [], offline: false });
    expect(s.read("Ideas/Boats.md")).toBe("# Boats\nsail");
    expect(d.local.read("Garden.md")).toBe("# Garden\nsoil");
    // Level now: nothing more to do.
    expect(await d.sync()).toMatchObject({ pushed: 0, pulled: 0, deleted: 0 });
  });

  test("edits go both ways, one note each", async () => {
    const d = device(s);
    d.local.edit("a.md", "a1");
    d.local.edit("b.md", "b1");
    await d.sync();
    d.local.edit("a.md", "a2 from here");
    await s.edit("b.md", "b2 from there");
    expect(await d.sync({ scan: true })).toMatchObject({ pushed: 1, pulled: 1 });
    expect(s.read("a.md")).toBe("a2 from here");
    expect(d.local.read("b.md")).toBe("b2 from there");
  });

  test("the first sync into a vault that already has notes merges: nothing is overwritten, nothing is lost", async () => {
    await s.edit("same.md", "same text");
    await s.edit("server only.md", "server");
    await s.edit("clash.md", "THE SERVER'S");
    const d = device(s);
    d.local.edit("same.md", "same text");
    d.local.edit("local only.md", "local");
    d.local.edit("clash.md", "MINE");
    const r = await d.sync({ scan: true });
    expect(r.conflicts).toEqual(["clash (conflict 2026-11-02).md"]);
    expect(r.errors).toEqual([]);
    // The server's text holds the name; mine is beside it, and went up too.
    expect(d.local.read("clash.md")).toBe("THE SERVER'S");
    expect(d.local.read("clash (conflict 2026-11-02).md")).toBe("MINE");
    expect(s.read("clash (conflict 2026-11-02).md")).toBe("MINE");
    expect(s.read("clash.md")).toBe("THE SERVER'S");
    expect(d.local.read("server only.md")).toBe("server");
    expect(s.read("local only.md")).toBe("local");
    expect(r.conflictCopies).toBe(1);
    expect(d.local.paths()).toEqual(s.paths());
  });

  test("a note edited on both sides keeps both versions", async () => {
    const d = device(s);
    d.local.edit("Plan.md", "# Plan\n- one");
    await d.sync();
    d.local.edit("Plan.md", "# Plan\n- one\n- mine");
    await s.edit("Plan.md", "# Plan\n- one\n- theirs");
    const r = await d.sync({ scan: true });
    expect(r.conflicts).toEqual(["Plan (conflict 2026-11-02).md"]);
    expect(d.local.read("Plan.md")).toBe("# Plan\n- one\n- theirs");
    expect(d.local.read("Plan (conflict 2026-11-02).md")).toBe("# Plan\n- one\n- mine");
    expect(s.read("Plan (conflict 2026-11-02).md")).toBe("# Plan\n- one\n- mine");
    // Settled: the next sync finds nothing to do, and doesn't make another copy.
    expect(await d.sync()).toMatchObject({ pushed: 0, pulled: 0, conflicts: [], conflictCopies: 1 });
  });

  test("a push that finds the server's note changed meanwhile keeps both", async () => {
    let interfere = false;
    const d = device(s, {
      http: bridge(s, async (req) => {
        if (interfere && req.method === "PUT") {
          interfere = false;
          await s.edit("Race.md", "server got there first");
        }
      }),
    });
    d.local.edit("Race.md", "v1");
    await d.sync();
    d.local.edit("Race.md", "mine");
    interfere = true;
    const r = await d.sync();
    expect(r.conflicts).toEqual(["Race (conflict 2026-11-02).md"]);
    expect(d.local.read("Race.md")).toBe("server got there first");
    expect(s.read("Race (conflict 2026-11-02).md")).toBe("mine");
  });

  test("a note edited here while a pull is writing it is not overwritten", async () => {
    const d = device(s);
    d.local.edit("Live.md", "v1");
    await d.sync();
    await s.edit("Live.md", "from the server");
    d.local.beforeWrite = (path) => {
      d.local.beforeWrite = undefined;
      if (path === "Live.md") d.local.edit("Live.md", "typed just now");
    };
    const r = await d.sync({ scan: true });
    // The pull backed off, saw the new edit, and kept both versions on the next round.
    expect(r.pulled).toBe(0);
    expect(r.conflicts).toEqual(["Live (conflict 2026-11-02).md"]);
    expect(d.local.read("Live.md")).toBe("from the server");
    expect(d.local.read("Live (conflict 2026-11-02).md")).toBe("typed just now");
  });

  test("deleting a note here sends it to Sink's trash; deleting it there sends it to the vault's trash", async () => {
    const d = device(s);
    d.local.edit("mine.md", "m");
    d.local.edit("theirs.md", "t");
    await d.sync();
    await d.local.trash("mine.md");
    await s.remove("theirs.md");
    const r = await d.sync({ scan: true });
    expect(r).toMatchObject({ deleted: 2, errors: [] });
    expect(s.has("mine.md")).toBe(false);
    expect(readFileSync(join(s.vaultDir, ".trash/mine.md"), "utf8")).toBe("m");
    expect(d.local.has("theirs.md")).toBe(false);
    expect(d.local.trashed()).toEqual([".trash/mine.md", ".trash/theirs.md"]);
    expect(await d.sync({ scan: true })).toMatchObject({ deleted: 0 });
  });

  test("a server edit between listing and deleting a file wins over the local deletion", async () => {
    const d = device(s, {
      http: bridge(s, async (req) => {
        if (req.method === "DELETE") await s.edit(new URL(req.url).searchParams.get("path")!, "last-minute edit");
      }),
    });
    for (const path of ["Race.md", "image.png"]) {
      d.local.edit(path, "v1");
      await d.sync();
      await d.local.trash(path);
      expect(await d.sync()).toMatchObject({ deleted: 0, pulled: 1, errors: [] });
      expect(s.read(path)).toBe("last-minute edit");
      expect(d.local.read(path)).toBe("last-minute edit");
      expect(await d.sync()).toMatchObject({ deleted: 0, pulled: 0, pushed: 0 });
    }
  });

  test("a note deleted on the server but edited here since comes back to the server", async () => {
    const d = device(s);
    d.local.edit("Keep.md", "v1");
    await d.sync();
    await s.remove("Keep.md");
    d.local.edit("Keep.md", "v2, I was still working on it");
    await d.sync({ scan: true });
    expect(s.read("Keep.md")).toBe("v2, I was still working on it");
  });

  test("a note edited on the server but deleted here comes back here", async () => {
    const d = device(s);
    d.local.edit("Back.md", "v1");
    await d.sync();
    await d.local.trash("Back.md");
    await s.edit("Back.md", "v2");
    await d.sync({ scan: true });
    expect(d.local.read("Back.md")).toBe("v2");
  });

  test("a file the server can't read is left alone here and there, and the rest syncs", async () => {
    for (const path of ["pic.png", "Shut/in.png"]) await s.edit(path, png);
    const d = device(s);
    await d.sync({ scan: true });
    writeFileSync(join(s.vaultDir, "pic.png"), "changed there");
    chmodSync(join(s.vaultDir, "pic.png"), 0);
    chmodSync(join(s.vaultDir, "Shut"), 0);
    d.local.edit("Shut/new.png", "new here");
    await s.edit("Note.md", "# Note");
    try {
      for (let i = 0; i < 2; i++) expect(await d.sync({ scan: true })).toMatchObject({ pulled: 1 - i, pushed: 0, deleted: 0, blocked: null, offline: false, errors: [{}, {}] });
      expect(d.local.paths()).toEqual(["Note.md", "Shut/in.png", "Shut/new.png", "pic.png"]);
    } finally {
      chmodSync(join(s.vaultDir, "pic.png"), 0o600);
      chmodSync(join(s.vaultDir, "Shut"), 0o700);
    }
    expect(await d.sync({ scan: true })).toMatchObject({ pulled: 1, pushed: 1, deleted: 0, errors: [] });
    expect(d.local.paths()).toEqual(s.paths());
  });

  test("a rename is a move on the server, not a delete and upload", async () => {
    const d = device(s);
    d.local.edit("Old name.md", "# Old\nbody");
    d.local.edit("Index.md", "see [[Old name]]");
    await d.sync();
    d.local.rename("Old name.md", "Notes/New name.md");
    trackRename(d.state, "Old name.md", "Notes/New name.md");
    // Obsidian rewrites links on rename; the server does too, to the same text.
    d.local.edit("Index.md", "see [[New name]]");
    const r = await d.sync();
    expect(r.errors).toEqual([]);
    expect(s.read("Notes/New name.md")).toBe("# Old\nbody");
    expect(s.has("Old name.md")).toBe(false);
    expect(s.read("Index.md")).toBe("see [[New name]]");
    // Moved, not deleted: nothing in the trash, no conflict copy, and the history came along.
    expect(s.paths().filter((p) => p.includes("conflict"))).toEqual([]);
    expect(existsSync(join(s.vaultDir, ".trash"))).toBe(false);
    expect(await d.sync()).toMatchObject({ pushed: 0, pulled: 0, deleted: 0, conflicts: [] });
    expect(d.state.renames).toEqual([]);
  });

  test("a note renamed here and edited on the server is one note, with the new name and the new text", async () => {
    const d = device(s);
    d.local.edit("A.md", "v1");
    d.local.edit("Index.md", "see [[A]]");
    await d.sync();
    d.local.rename("A.md", "B.md");
    trackRename(d.state, "A.md", "B.md");
    d.local.edit("Index.md", "see [[B]]");
    await s.save("A.md", "v2 on the server");
    expect(await d.sync({ scan: true })).toMatchObject({ pulled: 1, conflicts: [], errors: [] });
    expect(s.paths()).toEqual(["B.md", "Index.md"]);
    expect(d.local.paths()).toEqual(["B.md", "Index.md"]);
    for (const side of [s, d.local]) {
      expect(side.read("B.md")).toBe("v2 on the server");
      expect(side.read("Index.md")).toBe("see [[B]]");
    }
  });

  test("a note renamed and edited here, and edited on the server, keeps both texts under the new name", async () => {
    const d = device(s);
    d.local.edit("A.md", "v1");
    await d.sync();
    d.local.rename("A.md", "B.md");
    trackRename(d.state, "A.md", "B.md");
    d.local.edit("B.md", "mine");
    await s.save("A.md", "theirs");
    expect((await d.sync({ scan: true })).conflicts).toEqual(["B (conflict 2026-11-02).md"]);
    expect(s.paths()).toEqual(["B (conflict 2026-11-02).md", "B.md"]);
    expect(s.read("B.md")).toBe("theirs");
    expect(s.read("B (conflict 2026-11-02).md")).toBe("mine");
  });

  test("a different note put at the old name of one renamed on both sides isn't moved over it", async () => {
    const [d, other] = [device(s), device(s)];
    d.local.edit("A.md", "v1");
    await d.sync();
    await other.sync();
    other.local.rename("A.md", "C.md");
    trackRename(other.state, "A.md", "C.md");
    await other.sync();
    other.local.edit("A.md", "another note");
    await other.sync();
    d.local.rename("A.md", "B.md");
    trackRename(d.state, "A.md", "B.md");
    await d.sync();
    expect(s.read("A.md")).toBe("another note");
    expect(s.read("B.md")).toBe("v1");
    expect(s.read("C.md")).toBe("v1");
  });

  test("nor when the note renamed there has been edited since", async () => {
    const d = device(s);
    d.local.edit("A.md", "v1");
    await d.sync();
    d.local.rename("A.md", "B.md");
    trackRename(d.state, "A.md", "B.md");
    await s.vault.move("A.md", "C.md");
    await s.save("C.md", "v2");
    await s.vault.write("A.md", "another note", null);
    await d.sync();
    for (const side of [s, d.local]) expect(Object.fromEntries(side.paths().map((p) => [p, side.read(p)]))).toEqual({ "A.md": "another note", "B.md": "v1", "C.md": "v2" });
  });

  test("held deletions stay held when other files come, until confirmed or put back", async () => {
    const d = device(s);
    for (const n of [1, 2, 3, 4]) d.local.edit(`${n}.md`, `${n}`);
    await d.sync();
    for (const n of [1, 2, 3]) await d.local.trash(`${n}.md`);
    await s.vault.write("New.md", "new", null);
    expect((await d.sync()).blocked).toEqual({ local: 0, remote: 3 });
    expect((await d.sync()).blocked).toEqual({ local: 0, remote: 3 });
    expect(s.paths()).toHaveLength(5);
    d.local.edit("1.md", "1");
    expect((await d.sync()).blocked).toEqual({ local: 0, remote: 2 });
    expect((await d.sync({ confirmDeletes: true })).blocked).toBeNull();
    expect(s.paths()).toEqual(["1.md", "4.md", "New.md"]);
  });

  test("two devices renaming and editing at random never lose a line", async () => {
    let seed = 1;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 40; run++) {
      s = server();
      const devices = [device(s), device(s)];
      const lines: string[] = [];
      const names = () => `${["", "F/", "G/"][rand(3)]}${"abcde"[rand(5)]}.md`;
      for (let step = 0; step < 40; step++) {
        const d = devices[rand(2)]!;
        const have = d.local.paths();
        const path = have[rand(have.length || 1)];
        const what = rand(8);
        if (what < 3) {
          // Typing on in a note, or starting one.
          const at = what === 0 || !path ? names() : path;
          lines.push(`line ${lines.length};`);
          d.local.edit(at, `${d.local.has(at) ? d.local.read(at) : ""}${lines.at(-1)}\n`);
        } else if (what < 5 && path) {
          const to = names();
          if (d.local.has(to)) continue;
          d.local.rename(path, to);
          trackRename(d.state, path, to);
        } else if (what === 5 && s.paths().length) {
          const at = s.paths()[rand(s.paths().length)]!;
          lines.push(`line ${lines.length};`);
          await s.edit(at, `${s.read(at)}${lines.at(-1)}\n`);
        } else await d.sync({ scan: true });
      }
      for (let i = 0; i < 3; i++) for (const d of devices) expect(await d.sync({ scan: true })).toMatchObject({ errors: [], offline: false });
      const text = s.paths().map(s.read).join("");
      expect(lines.filter((l) => !text.includes(l))).toEqual([]);
      for (const d of devices) {
        expect(d.local.paths()).toEqual(s.paths());
        for (const path of s.paths()) expect(d.local.read(path)).toBe(s.read(path));
      }
    }
  }, 60_000);

  test("renaming a folder moves each note in it", async () => {
    const d = device(s);
    d.local.edit("Work/a.md", "a");
    d.local.edit("Work/deep/b.md", "b");
    await d.sync();
    d.local.rename("Work/a.md", "Job/a.md");
    d.local.rename("Work/deep/b.md", "Job/deep/b.md");
    trackFolderRename(d.state, "Work", "Job");
    const r = await d.sync();
    expect(r).toMatchObject({ errors: [], deleted: 0 });
    expect(s.paths().sort()).toEqual(["Job/a.md", "Job/deep/b.md"]);
    expect(existsSync(join(s.vaultDir, ".trash"))).toBe(false);
  });

  test("a rename done without telling the engine still works, as a delete and an upload", async () => {
    const d = device(s);
    d.local.edit("Before.md", "text");
    await d.sync();
    d.local.rename("Before.md", "After.md");
    await d.sync();
    expect(s.paths()).toEqual(["After.md"]);
    expect(s.read(".trash/Before.md")).toBe("text");
  });

  test("offline: edits stay, and go up when the connection is back", async () => {
    let online = false;
    const inner = bridge(s);
    const d = device(s, {
      http: async (req) => {
        if (!online) throw new Error("network down");
        return inner(req);
      },
    });
    d.local.edit("Trip.md", "packing list");
    const r = await d.sync();
    expect(r.offline).toBe(true);
    expect(d.local.read("Trip.md")).toBe("packing list");
    expect(s.paths()).toEqual([]);

    online = true;
    expect(await d.sync()).toMatchObject({ offline: false, pushed: 1 });
    expect(s.read("Trip.md")).toBe("packing list");

    // And edits made while away, after a sync, wait the same way.
    online = false;
    d.local.edit("Trip.md", "packing list, plus socks");
    expect((await d.sync()).offline).toBe(true);
    online = true;
    await d.sync();
    expect(s.read("Trip.md")).toBe("packing list, plus socks");
  });

  test("a server that answers 503 (its storage is away) counts as offline, and nothing is deleted", async () => {
    const d = device(s);
    d.local.edit("Safe.md", "x");
    await d.sync();
    const down = device(s, { http: async () => ({ status: 503, text: "{}", arrayBuffer: new ArrayBuffer(0) }) });
    Object.assign(down.state, d.state);
    expect((await down.sync()).offline).toBe(true);
    expect(d.local.read("Safe.md")).toBe("x");
  });

  test("an empty server (a share that didn't mount) can't empty the vault by itself", async () => {
    const d = device(s);
    for (let i = 0; i < 12; i++) d.local.edit(`n${i}.md`, `note ${i}`);
    await d.sync();
    for (let i = 0; i < 12; i++) await s.remove(`n${i}.md`);
    const held = await d.sync({ scan: true });
    expect(held.blocked).toEqual({ local: 12, remote: 0 });
    expect(d.local.paths().length).toBe(12);

    // Confirmed, they go to the vault's trash, still recoverable.
    const done = await d.sync({ confirmDeletes: true });
    expect(done).toMatchObject({ deleted: 12, blocked: null });
    expect(d.local.trashed().length).toBe(12);
  });

  test("nor can it empty a vault of a few notes, though one edited here goes back up", async () => {
    const d = device(s);
    for (let i = 0; i < 5; i++) d.local.edit(`n${i}.md`, `note ${i}`);
    await d.sync();
    for (let i = 0; i < 5; i++) await s.remove(`n${i}.md`);
    d.local.edit("n0.md", "still writing");
    expect((await d.sync({ scan: true })).blocked).toEqual({ local: 4, remote: 0 });
    expect(d.local.paths().length).toBe(5);
    expect(await d.sync({ confirmDeletes: true })).toMatchObject({ deleted: 4, blocked: null });
  });

  test("a note missing from the server's index but still there isn't deleted here", async () => {
    const d = device(s);
    d.local.edit("Indexed.md", "x");
    await d.sync();
    // The index lost it (a rebuilt database); the file is on disk.
    (s.vault as any).db.query("DELETE FROM notes WHERE path = 'Indexed.md'").run();
    const r = await d.sync();
    expect(r.deleted).toBe(0);
    expect(d.local.read("Indexed.md")).toBe("x");
    expect(await d.sync()).toMatchObject({ pushed: 0, deleted: 0, conflicts: [] });
  });

  test("hidden and unsyncable files never leave the vault", async () => {
    const d = device(s);
    d.local.edit(".obsidian/app.json", "{}");
    d.local.edit(".obsidian/plugins/sink/data.json", '{"token":"secret"}');
    d.local.edit(".trash/old.md", "x");
    d.local.edit("node_modules/pkg/readme.md", "x");
    d.local.edit("bad:name.md", "x");
    d.local.edit("ok.md", "x");
    expect(await d.sync()).toMatchObject({ pushed: 1, errors: [] });
    expect(s.paths()).toEqual(["ok.md"]);
  });
});

describe("attachments", () => {
  test("images and other files sync both ways, byte for byte", async () => {
    const d = device(s);
    d.local.edit("attachments/cat.png", png);
    d.local.edit("note.md", "![[cat.png]]");
    await s.edit("docs/manual.pdf", new Uint8Array([0, 1, 2, 255, 254]));
    const r = await d.sync({ scan: true });
    expect(r).toMatchObject({ pushed: 2, pulled: 1, errors: [] });
    expect(readFileSync(join(s.vaultDir, "attachments/cat.png"))).toEqual(Buffer.from(png));
    expect(readFileSync(join(d.local.dir, "docs/manual.pdf"))).toEqual(Buffer.from([0, 1, 2, 255, 254]));
    expect(await d.sync({ scan: true })).toMatchObject({ pushed: 0, pulled: 0 });
  });

  test("a file edited here is pushed against the server's hash, and a clash keeps both", async () => {
    const d = device(s);
    d.local.edit("data.bin", new Uint8Array([1, 2, 3]));
    await d.sync();
    d.local.edit("data.bin", new Uint8Array([1, 2, 3, 4]));
    await d.sync();
    expect(readFileSync(join(s.vaultDir, "data.bin"))).toEqual(Buffer.from([1, 2, 3, 4]));

    d.local.edit("data.bin", new Uint8Array([9, 9]));
    await s.edit("data.bin", new Uint8Array([7, 7, 7]));
    const r = await d.sync({ scan: true });
    expect(r.conflicts).toEqual(["data (conflict 2026-11-02).bin"]);
    expect(readFileSync(join(d.local.dir, "data.bin"))).toEqual(Buffer.from([7, 7, 7]));
    expect(readFileSync(join(d.local.dir, "data (conflict 2026-11-02).bin"))).toEqual(Buffer.from([9, 9]));
    expect(readFileSync(join(s.vaultDir, "data (conflict 2026-11-02).bin"))).toEqual(Buffer.from([9, 9]));
  });

  test("deleting and renaming a file here follow on the server", async () => {
    const d = device(s);
    d.local.edit("img/a.png", png);
    d.local.edit("img/b.png", new Uint8Array([...png, 1]));
    await d.sync();
    await d.local.trash("img/a.png");
    d.local.rename("img/b.png", "pics/b.png");
    trackRename(d.state, "img/b.png", "pics/b.png");
    expect(await d.sync()).toMatchObject({ deleted: 1, errors: [] });
    expect(s.paths()).toEqual(["pics/b.png"]);
    expect(existsSync(join(s.vaultDir, ".trash/img/a.png"))).toBe(true);
  });

  test("a file that's too big for the server is reported, and the rest still syncs", async () => {
    const d = device(s);
    d.local.edit("huge.bin", new Uint8Array(6 * 1024 * 1024));
    d.local.edit("fine.md", "ok");
    const r = await d.sync();
    expect(r.pushed).toBe(1);
    expect(r.errors).toEqual([{ path: "huge.bin", message: "too large" }]);
    expect(d.local.has("huge.bin")).toBe(true);
  });

  test("the picture reaches the server before the note that shows it", async () => {
    const order: string[] = [];
    const d = device(s, {
      http: bridge(s, (req) => {
        if (req.method === "PUT") order.push(new URL(req.url).pathname.endsWith("attachment") ? "file" : "note");
      }),
    });
    d.local.edit("z.md", "![[p.png]]");
    d.local.edit("p.png", png);
    await d.sync();
    expect(order).toEqual(["file", "note"]);
  });
});

test("a sync that's cut off halfway resumes cleanly", async () => {
  let puts = 0;
  const d = device(s, {
    http: bridge(s, (req) => {
      if (req.method === "PUT" && ++puts === 3) throw new OfflineError("cut");
    }),
  });
  for (let i = 0; i < 6; i++) d.local.edit(`n${i}.md`, `note ${i}`);
  expect((await d.sync()).offline).toBe(true);
  expect(s.paths().length).toBeLessThan(6);
  expect(await d.sync()).toMatchObject({ offline: false, errors: [], conflicts: [] });
  expect(s.paths()).toEqual(d.local.paths());
});

test("renaming a note while a note that links to it has unsynced edits isn't a conflict", async () => {
  const d = device(s);
  d.local.edit("Old name.md", "body");
  d.local.edit("Index.md", "see [[Old name]]");
  await d.sync();
  d.local.rename("Old name.md", "New name.md");
  trackRename(d.state, "Old name.md", "New name.md");
  // Obsidian rewrote the link; the line under it was typed before the sync ran.
  d.local.edit("Index.md", "see [[New name]]\ntyped here");
  const r = await d.sync();
  expect(r.conflicts).toEqual([]);
  expect(d.local.read("Index.md")).toBe("see [[New name]]\ntyped here");
  expect(s.read("Index.md")).toBe("see [[New name]]\ntyped here");
  expect(s.paths()).toEqual(["Index.md", "New name.md"]);
});

/** A device whose next PUT reaches the server but whose answer is lost on the way back. */
function flaky() {
  const inner = bridge(s);
  const net = { loseAnswer: false };
  const d = device(s, {
    http: async (req) => {
      const res = await inner(req);
      if (net.loseAnswer && req.method === "PUT") {
        net.loseAnswer = false;
        throw new OfflineError("connection lost");
      }
      return res;
    },
  });
  return { ...d, net };
}

test("a save whose answer was lost doesn't conflict with the next edit", async () => {
  const d = flaky();
  d.local.edit("Trip.md", "socks");
  await d.sync();
  d.local.edit("Trip.md", "socks, hat");
  d.net.loseAnswer = true;
  expect((await d.sync()).offline).toBe(true);
  expect(s.read("Trip.md")).toBe("socks, hat");
  d.local.edit("Trip.md", "socks, hat, map");
  const r = await d.sync();
  expect(r.conflicts).toEqual([]);
  expect(s.read("Trip.md")).toBe("socks, hat, map");
});

test("a new note whose upload's answer was lost stays deleted once it's deleted here", async () => {
  const d = flaky();
  d.local.edit("Oops.md", "never mind");
  d.net.loseAnswer = true;
  expect((await d.sync()).offline).toBe(true);
  await d.local.trash("Oops.md");
  await d.sync();
  expect(d.local.has("Oops.md")).toBe(false);
  expect(s.has("Oops.md")).toBe(false);
});

test("an edit made just after a pull writes the file still reaches the server", async () => {
  const d = device(s);
  d.local.edit("Live.md", "v1");
  await d.sync();
  await s.edit("Live.md", "from the server");
  const stat = d.local.stat.bind(d.local);
  d.local.stat = async (path) => {
    d.local.stat = stat;
    d.local.edit(path, "from the server, typed on");
    return stat(path);
  };
  await d.sync({ scan: true });
  await d.sync({ scan: true });
  expect(s.read("Live.md")).toBe("from the server, typed on");
});

test("a server that takes a request and never answers counts as offline, and the next sync works", async () => {
  let hung: string | null = "/api/notes?brief=true";
  const http = bridge(s, (req) => (hung && req.url.endsWith(hung) ? new Promise<void>(() => {}) : undefined));
  const local = new DirLocal();
  const state = emptyState();
  const sync = (timeoutMs?: number) => new SyncEngine(local, new SinkApi("https://sink.test", s.token, http, undefined, timeoutMs), state).sync();
  local.edit("a.md", "a");
  expect((await sync(20)).offline).toBe(true);
  hung = null;
  expect(await sync()).toMatchObject({ offline: false, pushed: 1 });
});
