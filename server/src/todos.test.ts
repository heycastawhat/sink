import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { Vault } from "./notes";
import { editTodo, nextDate, nextOccurrence, parseQuick, parseTodos, setDone, todoRoutes } from "./todos";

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

test("repeats on a day of the month, or on a weekday every few weeks", () => {
  // 22 December 2026 is a Tuesday.
  const next = (rule: string, from = "2026-12-22") => nextDate(rule, from);
  expect(next("every month on the 1st")).toBe("2027-01-01");
  expect(next("every month on the 1st", "2027-01-01")).toBe("2027-02-01");
  expect(next("every 3 months on the 1st", "2027-01-01")).toBe("2027-04-01");
  expect(next("every month on the 1st and 15th", "2027-01-01")).toBe("2027-01-15");
  expect(next("every month on the last")).toBe("2026-12-31");
  expect(next("every month on the last", "2027-01-31")).toBe("2027-02-28");
  expect(next("every month on the 2nd Friday")).toBe("2027-01-08");
  expect(next("every month on the last Friday")).toBe("2026-12-25");
  expect(next("every month on the 2nd last Friday")).toBe("2027-01-22");
  // Months without the day are skipped, and a rule that never comes round doesn't look forever.
  expect(next("every month on the 31st", "2027-01-31")).toBe("2027-03-31");
  expect(next("every 12 months on the 30th", "2027-02-01")).toBeNull();
  expect(next("every month on the 1st", "9999-12-31")).toBeNull();

  expect(next("every 2 weeks on Tuesday")).toBe("2027-01-05");
  expect(next("every 2 weeks on Tue, Thu")).toBe("2026-12-24");
  expect(next("every 2 weeks on Tue, Thu", "2026-12-24")).toBe("2027-01-05");
  // Sunday ends the week.
  expect(next("every 2 weeks on Sunday", "2026-12-27")).toBe("2027-01-10");
  for (const bad of ["every month on the 0th", "every month on the 32nd", "every month on the 6th Friday", "every month on Friday", "every month on the 1st and last Friday", "every year on the 1st", "every day on Friday"]) {
    expect(next(bad)).toBeNull();
  }

  expect(nextOccurrence("- [ ] Rent 🔁 every month on the 1st ⏳ 2026-11-29 📅 2026-12-01", "2026-12-22")).toBe(
    "- [ ] Rent 🔁 every month on the 1st ⏳ 2026-12-30 📅 2027-01-01",
  );
});

test("quick add starts a repeat on the soonest day it names", () => {
  const q = (s: string) => parseQuick(s, "2026-12-22");
  expect(q("rent every month on the 1st at 9am")).toEqual({ text: "rent", every: "every month on the 1st", due: "2027-01-01", time: "09:00" });
  expect(q("recycling every 2 weeks on monday")).toMatchObject({ text: "recycling", due: "2026-12-28" });
  expect(q("filter every 3 months on the 1st")).toMatchObject({ text: "filter", due: "2027-01-01" });
  expect(q("water plants every 3 days")).toMatchObject({ text: "water plants", due: "2026-12-22" });
  expect(q("bins every tue")).toMatchObject({ text: "bins", every: "every tue", due: "2026-12-22" });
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

test("a todo sent again after a lost reply is added once, dated from the day it was typed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-todos-"));
  const db = openDb(":memory:");
  try {
    const vault = new Vault(db, dir);
    const app = todoRoutes(db, vault, "UTC");
    const add = (body: object) =>
      app.request("/todos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const offline = { text: "call mum tomorrow", natural: true, client_id: "a1", today: "2026-12-24" };
    const [first, second] = await Promise.all([add(offline), add(offline)]);
    expect(await second!.json()).toEqual(await first!.json());
    expect((await add(offline)).status).toBe(201);
    expect((await vault.read("Todo.md")).content).toBe("# Todo\n\n- [ ] call mum 📅 2026-12-25\n");
    expect((await add({ ...offline, today: "2026-02-30" })).status).toBe(400);
    // A failure isn't an answer: the same id can still go in.
    expect((await add({ text: "x", client_id: "b1", path: "../x.md" })).status).toBe(400);
    expect((await add({ text: "x", client_id: "b1" })).status).toBe(201);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
