import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db";
import { Vault } from "./notes";
import { localIso, localTime } from "./time";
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

test("reminder times follow a changed time zone after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-todos-"));
  const db = openDb(":memory:");
  try {
    await new Vault(db, dir, "UTC").write("A.md", "- [ ] Call mum (@2026-12-26 18:00)\n", null);
    // Same database and files, started again with SINK_TIMEZONE set.
    await new Vault(db, dir, "Pacific/Auckland").scan();
    const { remind_at } = db.query<{ remind_at: number }, []>("SELECT remind_at FROM todos").get()!;
    expect(new Date(remind_at).toISOString()).toBe("2026-12-26T05:00:00.000Z");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inline code can't open a fence or a comment", () => {
  const texts = (md: string) => parseTodos(md, "UTC").map((t) => t.text);
  expect(texts("```npm install```\n\n- [ ] after inline code")).toEqual(["after inline code"]);
  expect(texts("Comments open with `<!--` in HTML.\n\n- [ ] after a mention")).toEqual(["after a mention"]);
  expect(texts("```\n- [ ] in a fence\n```\n<!--\n- [ ] in a comment\n-->\n- [ ] out")).toEqual(["out"]);
});

test("a todo keeps repeating when another Tasks field follows the rule", () => {
  expect(nextOccurrence("- [ ] Bins 🔁 every week 🏁 keep 📅 2026-12-01", "2026-12-01")).toBe("- [ ] Bins 🔁 every week 🏁 keep 📅 2026-12-08");
  expect(nextOccurrence("- [ ] Bins 📅 2026-12-01 🔁 every week 🆔 abc123", "2026-12-01")).toBe("- [ ] Bins 📅 2026-12-08 🔁 every week 🆔 abc123");
});

test("quick add finds the repeat after an earlier 'every'", () => {
  expect(parseQuick("check every log every friday", "2026-12-22")).toEqual({ text: "check every log", every: "every friday", due: "2026-12-25", time: undefined });
});

test("a line of backticks, as a share link's visitor could write, doesn't stall the parser", () => {
  const start = performance.now();
  for (const line of ["`".repeat(60_000), `- [ ] ${"`".repeat(60_000)}`]) parseTodos(line, "UTC");
  expect(performance.now() - start).toBeLessThan(500);
  // Only a run of the same length closes inline code, so this comment is one.
  expect(parseTodos("a `<!-- ``` b\n- [ ] hidden\n-->\n- [ ] `<!--` shown", "UTC").map((t) => t.line)).toEqual([3]);
});

test("todos in quotes and callouts count, and code and comments in them end with the quote", () => {
  const texts = (md: string) => parseTodos(md, "UTC").map((t) => t.text);
  expect(texts("> [!todo] Trip\n> - [ ] passport 📅 2026-12-01\n>   - [x] visa\n>> 1. [ ] deeper\n>- [ ] tight")).toEqual(["passport", "visa", "deeper", "tight"]);
  expect(texts("> ```\n> - [ ] code\n> ```\n> - [ ] after\n\n>     - [ ] indented code\n")).toEqual(["after"]);
  expect(texts("> ```\n> - [ ] code\n\n- [ ] the quote ended the fence")).toEqual(["the quote ended the fence"]);
  expect(texts("> <!--\n> - [ ] hidden\n\n- [ ] the quote ended the comment")).toEqual(["the quote ended the comment"]);
  expect(texts("```\n> - [ ] code\n> ```\n- [ ] still code\n```\n- [ ] out")).toEqual(["out"]);
  expect(texts("- parent\n  > - [ ] quoted child\n    - [ ] child\n\nText\n\n    > - [ ] code")).toEqual(["quoted child", "child"]);
  expect(nextOccurrence("> - [ ] Bins 🔁 every week 📅 2026-12-01", "2026-12-01")).toBe("> - [ ] Bins 🔁 every week 📅 2026-12-08");
  expect(setDone("> - [ ] Bins", true, "2026-12-01")).toBe("> - [x] Bins ✅ 2026-12-01");
});

test("a line of spaces or backticks doesn't stall the server", () => {
  const start = performance.now();
  expect(parseTodos("- [ ] a" + " ".repeat(100_000) + "x", "UTC")[0]!.text).toBe("a x");
  parseTodos("`".repeat(100_000) + "x`", "UTC");
  expect(performance.now() - start).toBeLessThan(2000);
});

test("quick add keeps a time given before 'tonight', reads 'by 5pm', and drops the comma before a time", () => {
  const q = (s: string) => parseQuick(s, "2026-12-23");
  expect(q("drinks 8pm tonight")).toMatchObject({ text: "drinks", due: "2026-12-23", time: "20:00" });
  expect(q("drinks tonight")).toMatchObject({ text: "drinks", due: "2026-12-23", time: "19:00" });
  expect(q("submit report by 5pm")).toMatchObject({ text: "submit report", due: "2026-12-23", time: "17:00" });
  expect(q("call mum tomorrow, 6pm")).toMatchObject({ text: "call mum", due: "2026-12-24", time: "18:00" });
});

test("quick add leaves a repeat it can't write as typed", () => {
  expect(parseQuick("bins every other friday", "2026-12-23")).toEqual({ text: "bins every other friday" });
  expect(parseQuick("bins every 2nd tuesday", "2026-12-23")).toEqual({ text: "bins every 2nd tuesday" });
});

async function todoApi(run: (vault: Vault, post: (url: string, body: object) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "sink-todos-"));
  const db = openDb(":memory:");
  try {
    const vault = new Vault(db, dir);
    const app = todoRoutes(db, vault, "UTC");
    await run(vault, async (url, body) => {
      const res = await app.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a reminder time with no date to go on is refused, not dropped", () =>
  todoApi(async (vault, post) => {
    const path = "Tasks.md";
    // The day it was done or added isn't one to remind on.
    const text = "- [ ] milk\n- [ ] eggs ➕ 2026-01-01\n- [ ] tea ⏳ 2026-01-01\n";
    await vault.write(path, text, null);
    const edit = (line: number, raw: string, change: object) => post("/todos/edit", { path, line, raw, ...change });
    for (const [line, raw, change] of [
      [0, "- [ ] milk", { time: "17:00" }],
      [0, "- [ ] milk", { time: "17:00", due: null }],
      [1, "- [ ] eggs ➕ 2026-01-01", { time: "17:00" }],
    ] as const) {
      const out = await edit(line, raw, change);
      expect([out.status, out.body.error]).toEqual([400, "a reminder time needs a due date"]);
    }
    expect((await vault.read(path)).content).toBe(text);
    expect((await edit(0, "- [ ] milk", { time: null })).status).toBe(200);
    expect((await edit(2, "- [ ] tea ⏳ 2026-01-01", { time: "17:00" })).body.raw).toBe("- [ ] tea ⏳ 2026-01-01 (@2026-01-01 17:00)");

    expect((await post("/todos", { path, text: "bread", time: "17:00" })).status).toBe(400);
    expect((await post("/todos", { path, text: "bread", time: "17:00", natural: true })).status).toBe(400);
    expect((await vault.read(path)).content).not.toContain("bread");
    // The date can be in the text.
    const added = await post("/todos", { path, text: "bread tomorrow", time: "17:00", natural: true, today: "2026-01-01" });
    expect(added.body).toMatchObject({ raw: "- [ ] bread 📅 2026-01-02 (@2026-01-02 17:00)", time: "17:00" });
  }));

test("ticking an undated repeating todo twice from the same list ticks it once", () =>
  todoApi(async (vault, post) => {
    const path = "Tasks.md";
    const raw = "- [ ] Water plants 🔁 every day";
    const { mtime } = await vault.write(path, `${raw}\n`, null);
    await Bun.sleep(5);
    const tick = (seen?: number) => post("/todos/toggle", { path, line: 0, raw, done: true, mtime: seen });
    expect((await tick(mtime)).body.next).toBe(raw);
    const once = (await vault.read(path)).content;
    expect((await tick(mtime)).status).toBe(409);
    expect((await vault.read(path)).content).toBe(once);
    // From a list loaded since, it's the new copy that's meant; an app that doesn't say is taken at its word.
    expect((await tick((await vault.read(path)).mtime)).status).toBe(200);
    expect((await tick()).status).toBe(200);
  }));

test("undated repeating todos in one note can be ticked one after another from the same list", () =>
  todoApi(async (vault, post) => {
    const path = "Chores.md";
    const chores = ["- [ ] Dishes 🔁 every day", "- [ ] Bins 🔁 every day", "- [ ] Plants 🔁 every day"];
    const { mtime } = await vault.write(path, `${chores.join("\n")}\n`, null);
    await Bun.sleep(5);
    const tick = (line: number) => post("/todos/toggle", { path, line, raw: chores[line], done: true, mtime });
    for (const line of [0, 1, 2]) expect((await tick(line)).status).toBe(200);
    const all = (await vault.read(path)).content;
    expect(all.match(/\[x\]/g)).toHaveLength(3);
    for (const line of [0, 1, 2]) expect((await tick(line)).status).toBe(409);
    expect((await vault.read(path)).content).toBe(all);
  }));

test("undoing a tick puts back the mark an in-progress todo had", () =>
  todoApi(async (vault, post) => {
    const path = "Work.md";
    const raws = ["- [/] Report 📅 2026-12-01", "- [ ] Email", "- [$] Bins 🔁 every week 📅 2026-12-01", "- [x] Old ✅ 2026-01-01"];
    const before = `${raws.join("\n")}\n`;
    await vault.write(path, before, null);
    for (const line of [0, 1, 2]) {
      const { body } = await post("/todos/toggle", { path, line, raw: raws[line], done: true });
      expect((await vault.read(path)).content).toContain("- [x]");
      expect((await post("/todos/toggle", { path, line: body.line, raw: body.raw, done: false, next: body.next })).body.raw).toBe(raws[line]);
      expect((await vault.read(path)).content).toBe(before);
    }
    expect((await post("/todos/toggle", { path, line: 3, raw: raws[3], done: false })).body.raw).toBe("- [ ] Old");
    // The same words ticked from a blank box later go back to that.
    await vault.write("B.md", "- [/] Same\n", null);
    const first = (await post("/todos/toggle", { path: "B.md", line: 0, raw: "- [/] Same", done: true })).body;
    await vault.write("B.md", "- [ ] Same\n", (await vault.read("B.md")).hash);
    await post("/todos/toggle", { path: "B.md", line: 0, raw: "- [ ] Same", done: true });
    expect((await post("/todos/toggle", { path: "B.md", line: 0, raw: first.raw, done: false })).body.raw).toBe("- [ ] Same");
  }));

test("a scheduled date reminds as a due date does, unless there's one of those", () => {
  const at = (raw: string) => parseTodos(raw, "UTC")[0]!.remind_at;
  expect(at("- [ ] Call ⏳ 2026-12-01")).toBe(Date.parse("2026-12-01T09:00:00Z"));
  expect(at("- [ ] Call ⏳ 2026-12-01 📅 2026-12-05")).toBe(Date.parse("2026-12-05T09:00:00Z"));
  expect(at("- [ ] Call ⏳ 2026-12-01 (@2026-11-30 18:00)")).toBe(Date.parse("2026-11-30T18:00:00Z"));
  expect(at("- [ ] Call 🛫 2026-12-01")).toBeNull();
});

test("a time daylight saving skips is an hour later on the clock, everywhere", () => {
  const at = (time: string, zone: string) => localIso(new Date(localTime(time, zone)!), zone);
  expect(at("2026-03-08T02:30", "America/New_York")).toBe("2026-03-08T03:30:00-04:00");
  expect(at("2026-03-08T02:00", "America/Los_Angeles")).toBe("2026-03-08T03:00:00-07:00");
  expect(at("2026-09-27T02:30", "Pacific/Auckland")).toBe("2026-09-27T03:30:00+13:00");
  expect(at("2026-03-29T01:30", "Europe/London")).toBe("2026-03-29T02:30:00+01:00");
  // Every other half hour of the days around a change, either way, is the time it says.
  for (const [zone, days, skipped] of [
    ["America/New_York", ["2026-03-07", "2026-03-08", "2026-10-31", "2026-11-01"], /^2026-03-08T02/],
    ["Pacific/Auckland", ["2026-09-26", "2026-09-27", "2026-04-04", "2026-04-05"], /^2026-09-27T02/],
    ["Europe/London", ["2026-03-28", "2026-03-29", "2026-10-24", "2026-10-25"], /^2026-03-29T01/],
  ] as const) {
    for (const day of days) {
      for (let half = 0; half < 48; half++) {
        const time = `${day}T${String(half >> 1).padStart(2, "0")}:${half % 2 ? "30" : "00"}`;
        if (!skipped.test(time)) expect(at(time, zone).slice(0, 16)).toBe(time);
      }
    }
  }
});
