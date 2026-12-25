import { beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrations, openDb } from "./db";
import { assistantWrites, inlineTags, parseNote, parseSearch, readFrontmatter, setFrontmatterKey, toFtsQuery, Vault } from "./notes";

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

/** Runs `during` once a walk over many notes is under way. */
async function mid<T>(walk: Promise<T>, during: () => Promise<unknown>): Promise<T> {
  await Bun.sleep(1);
  await during();
  return walk;
}
const fill = (n: number, content: (i: number) => string) => {
  for (let i = 0; i < n; i++) writeFileSync(file(`n${i}.md`), content(i));
};

test("a file that goes mid-walk doesn't fail the scan, the attachment list or the export", async () => {
  fill(400, String);
  for (let i = 0; i < 400; i++) writeFileSync(file(`p${i}.png`), "x");
  // Half of the files go while the walk is on its way to them, whatever order they come in.
  const drop = (from: number) => async () => {
    for (let i = from; i < from + 100; i++) {
      rmSync(file(`n${i}.md`));
      rmSync(file(`p${i}.png`));
    }
  };
  expect((await mid(vault.scan(), drop(0))).notes).toBeGreaterThanOrEqual(300);
  await mid(vault.attachments(), drop(100));
  const names: string[] = [];
  for await (const f of vault.allFiles([])) {
    if (!names.length) await drop(200)();
    names.push(f.path);
  }
  expect(names.length).toBeGreaterThanOrEqual(200);
});

test("notes trashed or moved during a scan don't come back, and restored ones stay", async () => {
  fill(200, (i) => `x${i}`);
  await vault.scan();
  for (let i = 0; i < 10; i++) await vault.trash(`n${i}.md`);
  fill(200, (i) => (i < 10 ? "back" : `changed ${i}`));
  for (let i = 0; i < 10; i++) rmSync(file(`n${i}.md`));
  await mid(vault.scan(), async () => {
    for (let i = 10; i < 100; i++) await vault.trash(`n${i}.md`);
    for (let i = 100; i < 200; i++) await vault.move(`n${i}.md`, `Moved/n${i}.md`);
    for (let i = 0; i < 10; i++) await vault.restore(`n${i}.md`);
  });
  const paths = vault.manifest().map((n) => n.path);
  expect(paths.filter((p) => !existsSync(file(p)))).toEqual([]);
  expect(paths).toHaveLength(110);
});

test("a picture uploaded or a folder made during a scan is there after it", async () => {
  fill(300, String);
  mkdirSync(file("attachments"));
  let path = "";
  await mid(vault.scan(), async () => {
    path = await vault.saveAttachment("p.png", new Uint8Array([1]));
    await vault.createFolder("New");
  });
  expect(vault.resolveFile("p.png")).toBe(path);
  expect(vault.list().folders).toContain("New");
});

test("a save under way while its folder moves or goes to the trash leaves no second copy", async () => {
  for (const go of [(f: string) => vault.move(f, `${f} moved`), (f: string) => vault.trash(f)]) {
    for (let i = 0; i < 60; i++) {
      const folder = `F${i}`;
      const { path, hash } = await vault.create(folder, "x", "old");
      const saved = vault.write(path, "new", hash).catch(() => {});
      for (let k = 0; k < i % 12; k++) await stat(dir);
      await go(folder);
      await saved;
      expect(existsSync(file(path))).toBe(false);
    }
  }
}, 30_000);

test("accents split by macOS and composed ones are the same letters to links, embeds and search", async () => {
  const nfd = (s: string) => s.normalize("NFD");
  mkdirSync(file("attachments"));
  writeFileSync(file(`${nfd("Résumé")}.md`), "hi");
  writeFileSync(file(`attachments/${nfd("Reçu")}.png`), "x");
  await vault.create("", "a", "my résumé: [[Résumé]], [it](R%C3%A9sum%C3%A9.md), ![[Reçu.png]]");
  vault.extractor = async () => "taxi fare";
  await vault.scan();
  await vault.indexAttachments();
  expect(vault.backlinks(`${nfd("Résumé")}.md`).map((b) => b.path)).toEqual(["a.md"]);
  expect(vault.resolveFile("Reçu.png")).toBe(`attachments/${nfd("Reçu")}.png`);
  expect(found("taxi")).toEqual(["a.md"]);
  expect(found(nfd("résumé"))).toContain("a.md");
  await vault.move(`${nfd("Résumé")}.md`, "CV.md");
  expect(text("a.md")).toBe("my résumé: [[CV]], [it](CV.md), ![[Reçu.png]]");
});

test("upgrading re-reads only the notes and files whose accents were stored split", () => {
  const path = join(dir, "old.db");
  const old = openDb(path);
  const nfd = "é".normalize("NFD");
  for (const [note, target] of [["a.md", nfd], ["b.md", "é"]] as const) {
    old.query("INSERT INTO notes (path, title, body, hash, size, mtime, indexed_at) VALUES (?, 'x', 'x', 'x', 1, 5, 5)").run(note);
    old.query("INSERT INTO links VALUES (?, ?, 'x')").run(note, target);
    old.query("INSERT INTO attachment_text (path, name, lpath, size, mtime, text) VALUES (?, ?, ?, 1, 1, 'x')").run(target, target, target);
  }
  old.exec(migrations.find((m) => m.includes("links WHERE target GLOB"))!);
  expect(old.query("SELECT path, mtime FROM notes ORDER BY path").values()).toEqual([["a.md", 0], ["b.md", 5]]);
  expect(old.query("SELECT path FROM attachment_text").values()).toEqual([["é"]]);
  old.close();
});

test("markdown links by a relative path follow a rename, and stay when they still fit", async () => {
  await vault.create("Work/Notes", "todo", "x");
  await vault.create("Work", "index", "[t](Notes/todo.md#Top)");
  await vault.move("Work", "Job");
  expect(text("Job/index.md")).toBe("[t](Notes/todo.md#Top)");
  await vault.move("Job/Notes/todo.md", "Job/Notes/done.md");
  expect(text("Job/index.md")).toBe("[t](Job/Notes/done.md#Top)");
  // Another note answers to the same path: not ours to change.
  await vault.create("Home/Notes", "done", "y");
  await vault.create("Home", "index", "[t](Notes/done.md)");
  await vault.move("Job/Notes/done.md", "Job/Notes/old.md");
  expect(text("Home/index.md")).toBe("[t](Notes/done.md)");
});

test("a comment after a property doesn't turn it off", () => {
  const note = parseNote("a.md", "---\nprivate: true # not for assistants\npinned: \"yes\"  # top\ncolor: Red # urgent\npublish: false # not true\n---\nx");
  expect(note).toMatchObject({ private: true, pinned: true, color: "red", publish: false });
});

test("todos leave the list when their note moves into Templates, and come back with it", async () => {
  const listed = () => db.query("SELECT path FROM todos ORDER BY path").values().flat();
  await vault.create("", "Trip", "# Packing\n- [ ] passport");
  await vault.create("Lists", "Shop", "- [ ] milk");
  await vault.move("Trip.md", "Templates/Trip.md");
  await vault.move("Lists", "Templates/Lists");
  expect(listed()).toEqual([]);
  await vault.move("Templates/Trip.md", "Trip.md");
  await vault.move("Templates/Lists", "Lists");
  expect(listed()).toEqual(["Lists/Shop.md", "Trip.md"]);
});

test("a picture embedded by a relative path isn't swapped for another of the same name", async () => {
  for (const folder of ["attachments", "A/img", "B/img"]) {
    mkdirSync(file(folder), { recursive: true });
    writeFileSync(file(`${folder}/image.png`), folder);
  }
  await vault.scan();
  expect(vault.resolveFile("../B/img/image.png")).toBe("B/img/image.png");
  expect(vault.resolveFile("b/img/Image.png", { exact: true })).toBe("B/img/image.png");
  expect(vault.resolveFile("image.png")).toBe("attachments/image.png");
  expect(vault.resolveFile("gone/image.png")).not.toBeNull();
});

test("a # in any kind of code block isn't a tag", () => {
  expect(inlineTags("~~~\n#one\n~~~\n````\n```\n#two\n````\n> ```\n> #three\n> ```\n#four\n\n```\n#five")).toEqual(["four"]);
});

test("the trash can be listed while notes in it are restored or purged", async () => {
  mkdirSync(file(".trash"));
  for (let i = 0; i < 1000; i++) writeFileSync(file(`.trash/n${i}.md`), "x");
  const items = await mid(vault.listTrash(), async () => {
    await Bun.sleep(5);
    for (let i = 0; i < 1000; i += 2) rmSync(file(`.trash/n${i}.md`));
  });
  expect(items.length).toBeGreaterThanOrEqual(500);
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

test("a name too long for the disk is refused, not taken for storage being down", async () => {
  await vault.create("", "Ideas", "text");
  // Under 255 characters, but over 255 bytes.
  const long = "é".repeat(200);
  await expect(vault.move("Ideas.md", `${long}.md`)).rejects.toMatchObject({ status: 400 });
  await expect(vault.createFolder(long)).rejects.toMatchObject({ status: 400 });
  expect(text("Ideas.md")).toBe("text");
});

test("a PDF is still found by its text when its folder moves, without reading it again", async () => {
  let reads = 0;
  vault.extractor = async () => (reads++, "walrus");
  mkdirSync(file("Work"));
  writeFileSync(file("Work/Plan.pdf"), "x");
  await vault.create("", "Note", "![[Plan.pdf]]");
  await vault.scan();
  await vault.indexAttachments();
  await vault.move("Work", "Été/Job");
  expect(vault.searchDocuments('"walrus"', 5).map((d) => d.path)).toEqual(["Été/Job/Plan.pdf"]);
  expect((await vault.documents())[0]!.excerpt).toBe("walrus");
  await vault.move("Été/Job/Plan.pdf", "Été/Job/Other.pdf");
  expect(vault.searchDocuments('"walrus"', 5).map((d) => d.path)).toEqual(["Été/Job/Other.pdf"]);
  // The note's embed has the old name.
  expect(found("walrus")).toEqual([]);
  await vault.scan();
  await vault.indexAttachments();
  expect(reads).toBe(1);
});

test("a private note's file with a name from a Mac can't be trashed, moved or embedded by an assistant", async () => {
  const pdf = "Résumé.pdf".normalize("NFD");
  mkdirSync(file("Work"));
  writeFileSync(file(`Work/${pdf}`), "x");
  writeFileSync(file("Secret.md"), "---\nprivate: true\n---\n![[Résumé.pdf]]");
  await vault.scan();
  await assistantWrites.run(true, async () => {
    await expect(vault.trash(`Work/${pdf}`)).rejects.toMatchObject({ status: 404 });
    await expect(vault.move(`Work/${pdf}`, "Mine.pdf")).rejects.toMatchObject({ status: 404 });
    // Embedded in a note it can see, the file would be visible too.
    await expect(vault.write("Mine.md", "![[Résumé.pdf]]", null)).rejects.toMatchObject({ status: 403 });
  });
});

test("in: and # find folders and tags with accents stored split, as a Mac names them", async () => {
  mkdirSync(file("Été".normalize("NFD")));
  writeFileSync(file("Été/Plage.md".normalize("NFD")), "sable #café".normalize("NFD"));
  await vault.scan();
  for (const q of ["in:Été sable", "#café sable", "IN:été #CAFÉ sable"]) {
    const { text, filters } = parseSearch(q.normalize("NFC"));
    expect(vault.search(toFtsQuery(text)!, 5, filters!)).toHaveLength(1);
  }
});

test("a private note's file stays hidden from assistants when its folder is renamed or restored under another name", async () => {
  mkdirSync(file("Health"));
  writeFileSync(file("Health/scan.pdf"), "x");
  writeFileSync(file("Health/Notes.md"), "---\nprivate: true\n---\n![](Health/scan.pdf)");
  await vault.scan();
  const asked = (path: string) => assistantWrites.run(true, () => vault.readFile(path));
  await expect(asked("Health/scan.pdf")).rejects.toMatchObject({ status: 404 });
  await vault.move("Health", "Medical");
  await expect(asked("Medical/scan.pdf")).rejects.toMatchObject({ status: 404 });
  expect(await assistantWrites.run(true, () => vault.documents())).toEqual([]);
  expect((await vault.documents()).map((d) => d.path)).toEqual(["Medical/scan.pdf"]);
  const { trashed_to } = await vault.trash("Medical");
  await vault.createFolder("Medical");
  await vault.restore(trashed_to);
  await expect(asked("Medical 1/scan.pdf")).rejects.toMatchObject({ status: 404 });
  await vault.trash("Medical 1/scan.pdf");
  await vault.writeFile("Medical 1/scan.pdf", new Uint8Array(1), null);
  await vault.restore("Medical 1/scan.pdf");
  await expect(asked("Medical 1/scan 1.pdf")).rejects.toMatchObject({ status: 404 });
});

test("a new name can't have what breaks links, but names already there keep working", async () => {
  await vault.create("", "Plan", "x");
  await vault.create("", "Links", "[[Plan]]");
  for (const name of ["C# plan", "Plan [old]", "Plan ^2"]) {
    await expect(vault.move("Plan.md", `${name}.md`)).rejects.toMatchObject({ status: 400, message: expect.stringContaining("# ^ [ ]") });
    await expect(vault.createFolder(name)).rejects.toMatchObject({ status: 400 });
  }
  expect(text("Links.md")).toBe("[[Plan]]");
  expect(vault.backlinks("Plan.md")).toHaveLength(1);
  mkdirSync(file("C#"));
  writeFileSync(file("C#/Tips [1].md"), "x");
  await vault.scan();
  await vault.createFolder("C#/Old");
  await vault.move("C#/Tips [1].md", "C#/Old/Tips [1].md");
  await vault.move("Plan.md", "C#/Plan.md");
  await vault.move("C#", "Code");
  expect((await vault.read("Code/Old/Tips [1].md")).content).toBe("x");
  expect((await vault.create("", "Fix [bug] #3", "x")).path).toBe("Fix bug 3.md");
});

// Root may read everything.
test.skipIf(process.getuid?.() === 0)("a file or folder Sink may not read is skipped, and what it knew of it stays", async () => {
  await vault.create("", "Locked", "secret words");
  await vault.create("Shut", "In", "shut words");
  await vault.writeFile("Shut/deep/pic.png", new Uint8Array(1), null);
  await vault.create("", "Open", "x");
  await vault.scan();
  writeFileSync(file("Locked.md"), "changed since");
  writeFileSync(file("Added.md"), "new here");
  chmodSync(file("Locked.md"), 0);
  chmodSync(file("Shut"), 0);
  const deleted: string[] = [];
  vault.events.on("event", (e) => e.type === "note.deleted" && deleted.push(e.path));
  try {
    await vault.scan();
    expect(found("here")).toEqual(["Added.md"]);
    expect(vault.manifest().map((n) => n.path).sort()).toEqual(["Added.md", "Locked.md", "Open.md", "Shut/In.md"]);
    expect(vault.list().folders).toEqual(["Shut", "Shut/deep"]);
    expect(vault.resolveFile("pic.png")).toBe("Shut/deep/pic.png");
    // Listed but not searchable: no names can be looked up in it.
    chmodSync(file("Shut"), 0o400);
    await vault.scan();
    expect(vault.manifest()).toHaveLength(4);
    expect(deleted).toEqual([]);
  } finally {
    chmodSync(file("Locked.md"), 0o600);
    chmodSync(file("Shut"), 0o700);
  }
  await vault.scan();
  expect((await vault.read("Locked.md")).content).toBe("changed since");
  expect(found("changed")).toEqual(["Locked.md"]);
  rmSync(file("Shut"), { recursive: true });
  await vault.scan();
  expect(deleted).toEqual(["Shut/In.md"]);
});

test("notes with names as long as the disk allows are trashed, restored and copied again and again", async () => {
  // 252 bytes with letters of two, so a cut in the wrong place shows; and its folder as long.
  const name = "é".repeat(125);
  const long = `${name}.md`;
  for (const [path, folder] of [[long, false], [`${name}/Note.md`, true]] as const) {
    const top = folder ? name : long;
    const trashed: string[] = [];
    for (const n of [1, 2, 3]) {
      await vault.write(path, `text ${n}`, null);
      trashed.push((await vault.trash(top)).trashed_to);
    }
    expect(new Set(trashed).size).toBe(3);
    expect((await vault.listTrash()).map((t) => t.original)).toEqual([path, path, path]);
    for (const t of trashed) await vault.restore(t);
    const back = vault.manifest().map((n) => n.path);
    expect(back.map(text).sort()).toEqual(["text 1", "text 2", "text 3"]);
    expect(back).toContain(path);
    for (const p of back) {
      expect(p).not.toContain("\uFFFD");
      await vault.trash(p.split("/")[0]!);
    }
    await vault.emptyTrash();
  }
  await vault.write(long, "text", null);
  const copies = [await vault.duplicate(long), await vault.duplicate(long)].map((m) => m.path);
  expect(copies[0]).toEndWith(" copy.md");
  expect(copies[1]).toEndWith(" copy 1.md");
  const board = `${"b".repeat(240)}.excalidraw.md`;
  await vault.write(board, "x", null);
  await vault.trash(board);
  await vault.write(board, "y", null);
  expect((await vault.trash(board)).trashed_to).toEndWith(" 1.excalidraw.md");
});

test("frontmatter tags and aliases in every way YAML writes a list", () => {
  const fm = (yaml: string) => readFrontmatter(yaml.replace(/^\n/, ""));
  for (const yaml of [
    "tags: [a, b] # c",
    "tags: [a, b]",
    "tags: a, b # c",
    "tags: a b",
    "tags: ['a', \"#b\"]   ",
    "tags: #a #b",
    "tags:\n- a\n- b",
    "tags: # c\n  - a # c\n  - b",
    "tags:\n\n  - a\n  # c\n\n  - 'b' # c",
    "tags:\n  -   a\n  -\n  - b\ntitle: x",
    "tags: [\n  a, # c\n  b\n]",
    "tags: [a,\n  b]\ntitle: x",
    "tags: \n  [a, b]",
  ])
    expect([yaml, fm(yaml).tags]).toEqual([yaml, ["a", "b"]]);
  expect(fm("tags:\ntitle: x")).toMatchObject({ tags: [], title: "x" });
  expect(fm("tags: []\ntitle: x")).toMatchObject({ tags: [], title: "x" });
  // Never closed: only its own line, not the rest of the properties.
  expect(fm("tags: [a, b\ntitle: x\npinned: true")).toMatchObject({ tags: ["a", "b"], title: "x", pinned: true });
  expect(fm("tags: [c#, f]").tags).toEqual(["c#", "f"]);
  for (const yaml of ["aliases: [Soil mix, C#] # c", "aliases:\n  - Soil mix # c\n\n  - C#", "aliases: [\n  Soil mix,\n  C#\n]", "alias: Soil mix, C#"])
    expect([yaml, fm(yaml).aliases]).toEqual([yaml, ["Soil mix", "C#"]]);
});

test("text in a picture is found from a note that embeds it by part of its path", async () => {
  vault.extractor = async () => "boarding pass";
  await vault.writeFile("Trips/Japan/img/s.png", new Uint8Array(1), null);
  await vault.writeFile("img/other.png", new Uint8Array(1), null);
  await vault.indexAttachments();
  await vault.create("Trips/Japan", "Part", "![](img/s.png)");
  await vault.create("Trips/Japan", "Up", "![](../Japan/img/s.png)");
  await vault.create("", "Whole", "![[Trips/Japan/img/s.png]]");
  await vault.create("", "Name", "![[S.png]]");
  await vault.create("", "Not", "![](g/s.png) ![](xs.png) ![](img)");
  expect(found("boarding").sort()).toEqual(["Name.md", "Trips/Japan/Part.md", "Trips/Japan/Up.md", "Whole.md"]);
});

test("a half-typed word finds what the whole one does", async () => {
  await vault.create("", "Charity", "# Charity\n\nA small organization for relational poetry.");
  await vault.create("", "Private", "---\nprivate: true\n---\norganizing committees");
  await vault.create("", "Other", "nothing to see");
  vault.extractor = async () => "Reorganized happiness Categorization";
  await vault.writeFile("Files/Scan.pdf", new Uint8Array(1), null);
  await vault.indexAttachments();
  for (const word of ["organization", "relational"])
    for (let n = 1; n <= word.length; n++) expect([word.slice(0, n), found(word.slice(0, n))]).toEqual([word.slice(0, n), expect.arrayContaining(["Charity.md"])]);
  expect(found("poetry small organiz")).toEqual(["Charity.md"]);
  expect(vault.search(toFtsQuery("organiz")!, 5).find((n) => n.path === "Charity.md")!.snippet).toContain("[organization]");
  expect(assistantWrites.run(true, () => found("organiz"))).toEqual(["Charity.md"]);
  expect(found("ganiz")).toEqual([]);
  expect(found("nothing organiz")).toEqual([]);
  for (const q of ["categorizat", "happine"]) expect(vault.searchDocuments(toFtsQuery(q)!, 5).map((d) => d.path)).toEqual(["Files/Scan.pdf"]);
});

test("a trashed folder of only pictures is in the trash list, to restore or delete", async () => {
  const pic = (path: string) => vault.writeFile(path, new Uint8Array(3), null);
  const listed = async () => (await vault.listTrash()).map((t) => ({ path: t.path, title: t.title, excerpt: t.excerpt, size: t.size, original: t.original }));
  await pic("Trips/Japan/a.png");
  await pic("Trips/Japan/more/b.jpg");
  await vault.trash("Trips/Japan");
  const japan = { path: "Trips/Japan", title: "Japan", excerpt: "2 files", size: 6, original: "Trips/Japan" };
  expect(await listed()).toEqual([japan]);
  await vault.restore("Trips/Japan");
  expect(existsSync(file("Trips/Japan/more/b.jpg"))).toBe(true);
  expect(await listed()).toEqual([]);

  // One with a note in it shows as that note, as before.
  await vault.create("Mixed", "Note", "x");
  await pic("Mixed/c.png");
  await vault.trash("Mixed");
  expect(await listed()).toMatchObject([{ path: "Mixed/Note.md" }]);
  await vault.emptyTrash();

  // Deleted for good, but not the note trashed into its place since.
  await vault.trash("Trips/Japan");
  await vault.create("Trips/Japan", "Later", "keep me");
  await vault.trash("Trips/Japan/Later.md");
  expect((await listed()).map((t) => t.path).sort()).toEqual(["Trips/Japan", "Trips/Japan/Later.md"]);
  await vault.deleteForever("Trips/Japan");
  expect((await listed()).map((t) => t.path)).toEqual(["Trips/Japan/Later.md"]);
  expect(existsSync(file(".trash/Trips/Japan/a.png"))).toBe(false);
  await vault.deleteForever("Trips/Japan/Later.md");
  expect(existsSync(file(".trash/Trips"))).toBe(false);

  // Assistants don't hear of what only a private note uses, by a folder's name either.
  await vault.create("", "Diary", "---\nprivate: true\n---\n![](Health/scan.png)");
  await pic("Health/scan.png");
  await vault.trash("Health");
  await vault.create("Secrets", "One", "---\nprivate: true\n---\nx");
  await pic("Secrets/d.png");
  await vault.trash("Secrets");
  expect(await assistantWrites.run(true, listed)).toEqual([]);
  expect((await listed()).map((t) => t.path).sort()).toEqual(["Health", "Secrets/One.md"]);
  // Only what Sink trashed as a folder can go that way.
  await expect(vault.deleteForever("Nope")).rejects.toMatchObject({ status: 400 });
});

test("path links to a note moved into a folder no link can name use the note's name", async () => {
  await vault.create("Work", "Plan", "x");
  await vault.create("", "Links", "[[Work/Plan|the plan]] [[Work/Plan#Goals]] [md](Work/Plan.md)");
  mkdirSync(file("C#"));
  await vault.scan();
  await vault.move("Work/Plan.md", "C#/Plan.md");
  expect(text("Links.md")).toBe("[[Plan|the plan]] [[Plan#Goals]] [md](C%23/Plan.md)");
  expect(vault.backlinks("C#/Plan.md")).toHaveLength(1);
});
