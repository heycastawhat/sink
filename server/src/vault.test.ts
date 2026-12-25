import { beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { setFrontmatterKey, toFtsQuery, Vault } from "./notes";

const day = 86_400_000;
let dir: string;
let db: ReturnType<typeof openDb>;
let vault: Vault;
const file = (rel: string) => join(dir, rel);
const text = (rel: string) => readFileSync(file(rel), "utf8");
const found = (word: string) => vault.search(toFtsQuery(word)!, 10).map((n) => n.path);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sink-vault-"));
  db = openDb(":memory:");
  vault = new Vault(db, dir);
});

test("two notes moved to the same place at once: one is refused, never overwritten", async () => {
  await vault.create("A", "Ideas", "from A");
  await vault.create("B", "Ideas", "from B");
  const done = await Promise.allSettled([vault.move("A/Ideas.md", "Ideas.md"), vault.move("B/Ideas.md", "Ideas.md")]);
  expect(done.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  const left = ["Ideas.md", "A/Ideas.md", "B/Ideas.md"].filter((p) => existsSync(file(p))).map(text);
  expect(left.sort()).toEqual(["from A", "from B"]);
});

test("two trashed notes from the same path restored at once both come back", async () => {
  for (const content of ["one", "two"]) {
    await vault.create("", "Ideas", content);
    await vault.trash("Ideas.md");
  }
  await Promise.all([vault.restore("Ideas.md"), vault.restore("Ideas 1.md")]);
  const back = readdirSync(dir).filter((p) => p.endsWith(".md")).map(text);
  expect(back.sort()).toEqual(["one", "two"]);
});

test("the purge doesn't take a just-trashed note for one trashed at that path long ago", async () => {
  await vault.create("G", "a", "a");
  await vault.trash("G");
  await vault.create("G", "x", "text x");
  await vault.trash("G/x.md");
  await vault.trash("G");
  // Brings x back too: it was trashed into this folder's place in the trash.
  await vault.restore("G");
  expect(text("G/x.md")).toBe("text x");
  db.query("UPDATE trash SET at = ?").run(Date.now() - 40 * day);
  await vault.trash("G");
  await vault.purgeTrash(30);
  expect(existsSync(file(".trash/G/a.md"))).toBe(true);
  expect(existsSync(file(".trash/G/x.md"))).toBe(true);
});

test("the purge leaves a note Obsidian trashed where Sink once trashed one", async () => {
  await vault.create("", "x", "text x");
  await vault.trash("x.md");
  db.query("UPDATE trash SET at = ?").run(Date.now() - 40 * day);
  // Put back by hand, then trashed again by Obsidian.
  renameSync(file(".trash/x.md"), file("x.md"));
  await vault.scan();
  renameSync(file("x.md"), file(".trash/x.md"));
  await vault.scan();
  await vault.purgeTrash(30);
  expect(existsSync(file(".trash/x.md"))).toBe(true);
});

test("a note that isn't UTF-8 is never rewritten with its letters lost", async () => {
  const bytes = Buffer.from("# Caf\xe9\n\n[[Soil]]\n", "latin1");
  writeFileSync(file("Cafe.md"), bytes);
  await vault.create("", "Soil", "x");
  await vault.scan();
  await vault.move("Soil.md", "Loam.md");
  expect(readFileSync(file("Cafe.md")).equals(bytes)).toBe(true);
  await expect(vault.setMeta("Cafe.md", { pinned: true })).rejects.toThrow("UTF-8");
  expect(readFileSync(file("Cafe.md")).equals(bytes)).toBe(true);
  // A byte order mark is UTF-8 all the same.
  writeFileSync(file("Bom.md"), "\uFEFFhi");
  await vault.setMeta("Bom.md", { pinned: true });
  expect(text("Bom.md")).toBe("\uFEFF---\npinned: true\n---\nhi");
});

test("a note deleted outside Sink keeps its history for as long as the trash would", async () => {
  await vault.create("", "A", "now");
  db.query("INSERT INTO versions (path, at, content) VALUES ('A.md', ?, 'before')").run(Date.now() - 40 * day);
  rmSync(file("A.md"));
  await vault.scan();
  await vault.purgeTrash(30);
  expect(vault.versions("A.md")).toHaveLength(1);
  await vault.purgeTrash(30, Date.now() + 31 * day);
  expect(vault.versions("A.md")).toHaveLength(0);
});

test("frontmatter only ends at a line of its own", async () => {
  expect(setFrontmatterKey("---\ntitle: Plan ---\ntags: [x]\n---\nbody\n", "pinned", "true")).toBe(
    "---\ntitle: Plan ---\ntags: [x]\npinned: true\n---\nbody\n",
  );
  // A note that starts with a rule, and has a table.
  const rule = "---\nIntro\n\na | b\n--- | ---\n1 | 2\n";
  await vault.create("", "Rule", rule);
  await vault.setMeta("Rule.md", { pinned: true });
  await vault.setMeta("Rule.md", { pinned: false });
  expect(text("Rule.md")).toBe(rule);
  expect(setFrontmatterKey("---\n---\nbody", "pinned", "true")).toBe("---\npinned: true\n---\nbody");
});

test("a storage error on the first request doesn't last until a restart", async () => {
  const mount = file("mnt");
  const other = new Vault(openDb(":memory:"), mount);
  rmSync(mount, { recursive: true });
  await other.read("a.md").catch(() => {});
  mkdirSync(mount);
  writeFileSync(join(mount, "a.md"), "hi");
  expect((await other.read("a.md")).content).toBe("hi");
});

test("one note that can't be rewritten doesn't stop links in the others following a rename", async () => {
  // Fine on Linux, but not a name Sink will write to.
  writeFileSync(file("0: odd.md"), "[[Soil]]");
  await vault.create("", "Soil", "x");
  await vault.scan();
  await vault.create("", "Plan", "[[Soil]]");
  await vault.move("Soil.md", "Loam.md");
  expect(text("Plan.md")).toBe("[[Loam]]");
});

test("renaming a note to a name another note has links to it by path", async () => {
  await vault.create("", "Loam", "the other one");
  await vault.create("Garden", "Soil", "x");
  await vault.create("", "Plan", "[[Soil|dirt]]");
  await vault.move("Garden/Soil.md", "Garden/Loam.md");
  expect(text("Plan.md")).toBe("[[Garden/Loam|dirt]]");
});

test("markdown links by file name follow a rename, and stay links when the name has parentheses", async () => {
  await vault.create("Garden", "Soil", "x");
  await vault.create("Garden", "Ref", "[x](Soil.md#pH)");
  await vault.move("Garden/Soil.md", "Garden/Loam.md");
  expect(text("Garden/Ref.md")).toBe("[x](Loam.md#pH)");
  await vault.move("Garden/Loam.md", "Garden/Loam (old).md");
  expect(vault.backlinks("Garden/Loam (old).md").map((b) => b.path)).toEqual(["Garden/Ref.md"]);
});

test("a rename leaves code alone", async () => {
  await vault.create("", "Soil", "x");
  const code = "```sh\nif [[Soil]]\n```\n\n`[[Soil]]` and ```[[Soil]]```\n";
  await vault.create("", "Ref", `${code}[[Soil]]\n`);
  await vault.move("Soil.md", "Loam.md");
  expect(text("Ref.md")).toBe(`${code}[[Loam]]\n`);
});

test("a note with a long non-Latin name can be saved", async () => {
  const name = "é".repeat(118) + ".md"; // 239 bytes; a file name may have 255
  writeFileSync(file(name), "hi");
  const { hash } = await vault.read(name);
  await vault.write(name, "hi there", hash);
  expect(text(name)).toBe("hi there");
});

test("moving onto the path of a note deleted outside Sink leaves no ghost in search", async () => {
  await vault.create("", "A", "alpha");
  await vault.create("", "B", "walrus");
  rmSync(file("B.md")); // no scan yet
  await vault.move("A.md", "B.md");
  await vault.create("", "C", "nothing");
  expect(found("walrus")).toEqual([]);
});

test("%% in code isn't a comment: what follows is still searched", async () => {
  await vault.create("", "D", "# D\n\n```mermaid\ngraph TD\n%% layout\nA-->B\n```\n\nThe walrus #tagged %%hidden%%\n");
  expect(found("walrus")).toEqual(["D.md"]);
  expect(found("hidden")).toEqual([]);
  expect(vault.list().notes[0]!.tags).toEqual(["tagged"]);
});

test("an outside edit first noticed by a read is still announced", async () => {
  await vault.create("", "A", "one");
  await vault.scan();
  const seen: string[] = [];
  vault.events.on("event", (e) => seen.push(`${e.type} ${e.path}`));
  writeFileSync(file("A.md"), "edited in Obsidian");
  await vault.read("A.md");
  await vault.scan();
  expect(seen).toEqual(["note.updated A.md"]);
});

test("a note is indexed in one transaction, however many links and todos it has", async () => {
  await vault.create("", "A", "one [[B]]\n- [ ] first\n");
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON links WHEN new.target = 'stop' BEGIN SELECT RAISE(ABORT, 'stop'); END");
  writeFileSync(file("A.md"), "two [[C]] and more\n- [ ] second\n[[Stop]]\n");
  await expect(vault.scan()).rejects.toThrow();
  expect(found("one")).toEqual(["A.md"]);
  expect(db.query<{ text: string }, []>("SELECT text FROM todos").all().map((t) => t.text)).toEqual(["first"]);
  expect(db.query<{ target: string }, []>("SELECT target FROM links").all().map((l) => l.target)).toEqual(["b"]);
});

test("search ranks first and gives each note its own snippet, filtered or not", async () => {
  await vault.create("Work", "Plan", "walrus walrus walrus #big");
  await vault.create("Work", "Log", `${"filler words here ".repeat(40)} a walrus at the end`);
  await vault.create("", "Loose", `the walrus outside ${"and much more ".repeat(10)}`);
  const hits = (limit: number, folders?: string[]) =>
    vault.search(toFtsQuery("walr")!, limit, folders && { folders, tags: [], todo: false }).map((n) => [n.path, n.snippet.includes("at the end") ? "end" : n.snippet.slice(0, 12)]);
  const all = [["Work/Plan.md", "[walrus] [wa"], ["Loose.md", "the [walrus]"], ["Work/Log.md", "end"]];
  expect(hits(10)).toEqual(all);
  expect(hits(2)).toEqual(all.slice(0, 2));
  expect(hits(10, ["work"])).toEqual([all[0]!, all[2]!]);
  expect(Object.keys(vault.search(toFtsQuery("walrus")!, 1)[0]!)).not.toContain("id");
});
