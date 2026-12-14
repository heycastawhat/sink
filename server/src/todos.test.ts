import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { Vault } from "./notes";
import { editTodo, nextDate, nextOccurrence, parseTodos, setDone, todoRoutes } from "./todos";

test("code lines cannot start lists or comments, and comments cannot start fences", () => {
  const md = [
    "    - [ ] example one",
    "    - [ ] example two",
    "\t- [ ] example three",
    "    <!--",
    "- [ ] visible",
    "<!--",
    "```",
    "-->",
    "- parent",
    "    - [ ] nested",
  ].join("\n");
  expect(parseTodos(md, "UTC").map((t) => t.text)).toEqual(["visible", "nested"]);
});

test("editing the displayed task text preserves one trailing Obsidian block id", () => {
  const raw = "- [ ] Rates 📅 2026-12-01 ^rates  ";
  const [todo] = parseTodos(raw, "UTC");
  expect(todo!.text).toBe("Rates");
  const edited = editTodo(raw, { text: "Pay " + todo!.text });
  expect(edited).toBe("- [ ] Pay Rates 📅 2026-12-01 ^rates  ");
  expect(setDone(edited, true, "2026-11-30")).toBe("- [x] Pay Rates 📅 2026-12-01 ✅ 2026-11-30 ^rates  ");
});

test("recurrence skips impossible dates and dates outside the four-digit year range", () => {
  expect(nextDate("every day", "9999-12-31")).toBeNull();
  expect(nextDate("every 10000 years", "2026-01-01")).toBeNull();
  for (const fields of ["📅 2026-99-01", "🛫 2026-02-31 📅 2026-03-01", "when done 🛫 2026-01-01 📅 2026-99-01"]) {
    expect(nextOccurrence("- [ ] Test 🔁 every day " + fields, "2026-01-01")).toBeNull();
  }
});

test("nested recurring tasks and quick add preserve CRLF notes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-todos-"));
  const db = openDb(":memory:");
  try {
    const vault = new Vault(db, dir);
    const app = todoRoutes(db, vault, "UTC");
    const path = "Tasks.md";
    const raw = "    - [ ] Run 🔁 every day 📅 2026-01-01";
    await vault.write(path, "- parent\r\n" + raw + "\r\nEnd", null);
    const post = (url: string, body: object) => app.request(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, ...body }),
    });
    const tick = await post("/todos/toggle", { raw, line: 1, done: true });
    expect(await tick.json()).toMatchObject({ next: raw.replace("01-01", "01-02"), line: 2 });
    expect((await post("/todos", { text: "Milk" })).status).toBe(201);
    expect((await vault.read(path)).content.split("\r\n").slice(3)).toEqual(["End", "- [ ] Milk", ""]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
