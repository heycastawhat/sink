import type { Database } from "bun:sqlite";
import { once } from "./once";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AuthEnv } from "./auth";
import { switched } from "./switched";
import { localIso, localTime } from "./time";
import { VaultError, type Vault } from "./notes";

/**
 * Todos are checkbox lines in notes (every `- [ ]` in every note counts, dated or not), written the way Obsidian's Tasks plugin writes them, so both apps read the same file:
 *   - [ ] Pay rates 📅 2026-11-02 ⏫
 *   - [x] Book flights ✅ 2026-10-20
 *   - [ ] Call mum (@2026-10-30 18:00)        <- reminder time, the Obsidian Reminder plugin's syntax
 * A due date with no reminder time reminds at 9am that day. A scheduled date (⏳) stands in for a missing due date,
 * reminder included; a start date (🛫) keeps the todo out of the way until then.
 */

export const TODO_FILE = "Todo.md";
const TASK = /^([\s>]*(?:[-*+]|\d+[.)])\s+\[)(.)(\]\s+)(.*)$/;
const DATE = String.raw`\d{4}-\d{2}-\d{2}`;
// Whitespace is only tried from where a run of it starts (here and below): from every character of a long run is quadratic.
const FIELD = new RegExp(String.raw`(?:(?<!\s)\s+)?(?:[📅⏳🛫✅➕❌]️?\s*${DATE}|[⏫🔼🔽🔺⏬]️?|🔁️?[^📅⏳🛫✅➕❌⏫🔼🔽🔺⏬(#]*|\(@${DATE}(?:[ T]\d{1,2}:\d{2})?\))`, "gu");

export type Todo = {
  line: number;
  raw: string;
  text: string;
  status: "open" | "done" | "cancelled";
  due: string | null;
  remind_at: number | null;
  done_on: string | null;
  /** 0 highest (🔺), 1 high (⏫), 2 medium (🔼), 3 none, 4 low (🔽), 5 lowest (⏬). */
  priority: number;
  start: string | null;
  scheduled: string | null;
};

const PRIORITIES = ["🔺", "⏫", "🔼", "", "🔽", "⏬"];
const dateField = (mark: string, rest: string) => new RegExp(`${mark}\\uFE0F?\\s*(${DATE})`, "u").exec(rest)?.[1] ?? null;

const BLOCK_ID = /(?<!\s)\s+\^[\w-]+[ \t]*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * Every task line in a note, in quotes and callouts (`> - [ ]`) too, skipping frontmatter, code (fenced, or indented
 * four spaces outside a list) and HTML comments. Lines are 0-based.
 */
export function parseTodos(content: string, timeZone: string): Todo[] {
  const lines = content.split("\n");
  const out: Todo[] = [];
  let fence: string | null = null;
  // Inside an `<!-- ... -->` that began on an earlier line.
  let comment = false;
  // How many quotes deep that fence or comment opened: the end of the quote ends it.
  let openedAt = 0;
  // Where the last list item sat at each depth of quote, so a nested item four spaces in is a child, not an indented
  // code block; -1 (or nothing) outside a list.
  const listAt: number[] = [];
  const indentOf = (l: string) => /^[ \t]*/.exec(l)![0].replaceAll("\t", "    ").length;
  let i = 0;
  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((l, n) => n > 0 && l.trimEnd() === "---");
    if (end > 0) i = end + 1;
  }
  for (; i < lines.length; i++) {
    const full = lines[i]!.replace(/\r$/, "");
    const quote = /^(?:[ \t]*>)*/.exec(full)![0];
    const depth = quote.split(">").length - 1;
    if (depth < openedAt) {
      fence = null;
      comment = false;
      openedAt = 0;
    }
    if (!fence && !comment) {
      listAt.length = depth + 1;
      if (depth) {
        if (indentOf(full) >= 4 && (listAt[0] ?? -1) < 0) continue;
        if (!indentOf(full)) listAt[0] = -1;
      }
    }
    // In a fence outside a quote, a ">" is part of the code.
    const line: string = depth && (!fence || openedAt) ? full.slice(quote.length).replace(/^[ \t]/, "") : full;
    // A fence in a comment or indented code is literal, just as a comment in a fence is.
    const indent = indentOf(line);
    if (!fence && !comment && indent >= 4 && (listAt[depth] ?? -1) < 0) continue;
    const f = !comment && /^\s*(`{3,}(?=[^`]*$)|~~~+)/.exec(line);
    if (f) {
      if (!fence) {
        fence = f[1]!;
        openedAt = depth;
        if (!indent) listAt[depth] = -1;
      }
      // Only a bare run of the same mark, at least as long, closes it: "```js" inside a fence is content.
      else if (f[1]![0] === fence[0] && f[1]!.length >= fence.length && !line.trim().slice(f[1]!.length).trim()) fence = null;
      continue;
    }
    if (fence) continue;
    const inComment: boolean = comment;
    for (const mark of (inComment ? line : line.replace(/(?<!`)(`+)(?!`).{0,2000}?(?<!`)\1(?!`)/g, "")).matchAll(/<!--|-->/g)) comment = mark[0] === "<!--";
    if (!inComment) openedAt = comment ? depth : 0;
    if (inComment) continue;
    const item = LIST_ITEM.test(line);
    if (item) listAt[depth] = indent;
    else if (line.trim() && indent === 0) listAt[depth] = -1;
    const todo = parseTask(full, i, timeZone);
    if (todo) out.push(todo);
  }
  return out;
}

// A raw task from the client can be a nested list item even though its parent isn't in the request.
function parseTask(line: string, i: number, timeZone: string): Todo | null {
  const m = TASK.exec(line);
  if (!m) return null;
  const mark = m[2]!;
  const rest = m[4]!;
  const due = dateField("📅", rest);
  const scheduled = dateField("⏳", rest);
  const doneOn = dateField("✅", rest) ?? dateField("❌", rest);
  const priority = /[🔺⏫🔼🔽⏬]/u.exec(rest)?.[0];
  const remind = new RegExp(`\\(@(${DATE})(?:[ T](\\d{1,2}):(\\d{2}))?\\)`).exec(rest);
  const remindRaw = remind ? (remind[2] ? `${remind[1]}T${remind[2].padStart(2, "0")}:${remind[3]}:00` : remind[1]!) : (due ?? scheduled);
  const status = mark === " " || !/[xX-]/.test(mark) ? "open" : mark === "-" ? "cancelled" : "done";
  return {
    line: i,
    raw: line,
    text: rest.replace(BLOCK_ID, "").replace(FIELD, " ").replace(/\s+/g, " ").trim(),
    status,
    // A scheduled date or a reminder with no due date still dates the todo.
    due: due ?? scheduled ?? remind?.[1] ?? null,
    remind_at: remindRaw ? localTime(remindRaw, timeZone) : null,
    done_on: doneOn,
    priority: priority ? PRIORITIES.indexOf(priority) : 3,
    start: dateField("🛫", rest),
    scheduled,
  };
}

/** A `{{title}}`, `{{date}}` or `{{time:HH:mm}}` left in a template, to be filled in when a note is made from it. */
const PLACEHOLDER = /\{\{\s*(?:title|date|time)\s*(?::[^}]*)?\}\}/i;

/**
 * Whether a task line goes on the Todos list: every one with something written on it, except those in the Templates
 * folder and ones still holding a template placeholder, which are blanks to fill in and not things to do.
 */
export const listed = (path: string, t: Todo) => !!t.text && !/^templates\//i.test(path) && !PLACEHOLDER.test(t.raw);

/** Sets a task line's status, with the `✅ date` (done) or `❌ date` (cancelled) Tasks writes. */
export function setStatus(raw: string, status: "open" | "done" | "cancelled", today: string): string {
  const m = TASK.exec(raw);
  if (!m) throw new Error("not a task line");
  // A block id stays last, after the stamp, or Obsidian no longer reads it as one and links to it break.
  const id = BLOCK_ID.exec(m[4]!)?.[0] ?? "";
  const rest = m[4]!.slice(0, m[4]!.length - id.length).replace(new RegExp(`\\s*[✅❌]\\uFE0F?\\s*${DATE}`, "gu"), "");
  const [mark, stamp] = status === "done" ? ["x", ` ✅ ${today}`] : status === "cancelled" ? ["-", ` ❌ ${today}`] : [" ", ""];
  return `${m[1]}${mark}${m[3]}${rest}${stamp}${id}`;
}

/** Ticks or unticks one task line. */
export const setDone = (raw: string, done: boolean, today: string) => setStatus(raw, done ? "done" : "open", today);

/** A new task line from free text, with an optional due date (YYYY-MM-DD), reminder time (HH:mm) and repeat rule. */
export function todoLine(text: string, due?: string, time?: string, every?: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const repeat = every ? ` 🔁 ${every}` : "";
  if (due && time) return `- [ ] ${clean}${repeat} 📅 ${due} (@${due} ${time})`;
  return `- [ ] ${clean}${repeat}${due ? ` 📅 ${due}` : ""}`;
}

export const REMINDER = new RegExp(String.raw`\s*\(@(${DATE})(?:[ T](\d{1,2}:\d{2}))?\)`);
const NO_DAY = "a reminder time needs a due date";
const DUE = new RegExp(String.raw`\s*📅\uFE0F?\s*(${DATE})`, "u");
const SCHEDULED = new RegExp(String.raw`\s*⏳\uFE0F?\s*(${DATE})`, "u");

/**
 * A task line with new text, due date or reminder time; whatever isn't passed stays as it was. Other Tasks fields
 * (priority, recurrence, start dates) and a trailing block id are kept. Moving the date keeps the reminder's time
 * unless `time` says otherwise; null clears.
 */
export function editTodo(raw: string, change: { text?: string; due?: string | null; time?: string | null }): string {
  const m = TASK.exec(raw);
  if (!m) throw new Error("not a task line");
  let rest = m[4]!;
  const id = BLOCK_ID.exec(rest)?.[0] ?? "";
  rest = rest.slice(0, rest.length - id.length);
  if (change.text !== undefined) {
    const fields = (rest.match(FIELD) ?? []).map((f) => f.trim());
    rest = [change.text.replace(/\s+/g, " ").trim(), ...fields].join(" ");
  }
  if (change.due !== undefined || change.time !== undefined) {
    const reminder = REMINDER.exec(rest);
    const due = change.due === undefined ? (DUE.exec(rest)?.[1] ?? SCHEDULED.exec(rest)?.[1] ?? reminder?.[1] ?? null) : change.due;
    const time = change.time === undefined ? (reminder?.[2] ?? null) : change.time;
    if (change.time && !due) throw new VaultError(400, NO_DAY);
    // A todo dated only by its scheduled date (⏳) is moved by that, so it stays scheduled rather than becoming due.
    const mark = !DUE.test(rest) && SCHEDULED.test(rest) ? "⏳" : "📅";
    rest = rest.replace(DUE, "").replace(SCHEDULED, mark === "⏳" ? "" : "$&").replace(REMINDER, "");
    if (due) rest += ` ${mark} ${due}${time ? ` (@${due} ${time})` : ""}`;
  }
  return `${m[1]}${m[2]}${m[3]}${rest.trim()}${id}`;
}

// ---------- quick add ----------

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = String.raw`(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|nesday|sday|rsday|urday)?`;
// Whole month names only: "buy 3 novels" isn't the 3rd of November.
const MONTH_NAMES = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b`;
const TAIL_TIME = new RegExp(String.raw`\s+(?:at\s+|by\s+)?(noon|midnight|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})$`, "i");
const TAIL_DATE = new RegExp(
  String.raw`\s+(?:on\s+|by\s+|due\s+)?(today|tonight|tomorrow|tmrw|next week|in \d+ (?:days?|weeks?|months?)|(?:next\s+)?${DAY_NAMES}|\d{4}-\d{2}-\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+${MONTH_NAMES}|${MONTH_NAMES}\s+\d{1,2}(?:st|nd|rd|th)?)$`,
  "i",
);
/** "every other friday" is a repeat we can't write, not a todo called "bins every other" due on Friday. */
const EVERY_NTH = /\bevery\s+(?:other|second|third|fourth|last|\d+(?:st|nd|rd|th))$/i;
const TAIL_EVERY = /\s+(every\s+(?:(?!\bevery\b).)+)$/i;

function clock(word: string): string | null {
  const w = word.toLowerCase().replace(/\s+/g, "");
  if (w === "noon") return "12:00";
  if (w === "midnight") return "00:00";
  const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(w);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return h < 24 && min < 60 ? `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}` : null;
}

function day(word: string, today: string): string | null {
  const w = word.toLowerCase().replace(/\s+/g, " ");
  if (w === "today" || w === "tonight") return today;
  if (w === "tomorrow" || w === "tmrw") return addDays(today, 1);
  if (w === "next week") return nextDate("every monday", today);
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return realDate(w) ? w : null;
  const inN = /^in (\d+) (day|week|month)s?$/.exec(w);
  // Further off than this isn't a date anyone means (and past year 9999 isn't one we can write): leave it as typed.
  if (inN && Number(inN[1]) > 10_000) return null;
  if (inN) return inN[2] === "month" ? addMonths(today, Number(inN[1])) : addDays(today, Number(inN[1]) * (inN[2] === "week" ? 7 : 1));
  const named = /^(next )?([a-z]+)$/.exec(w);
  if (named) {
    const i = WEEKDAYS.findIndex((d) => d.startsWith(named[2]!.slice(0, 3)));
    // "friday" is the coming Friday, today if it's Friday; "next friday" is never today.
    if (i >= 0) return nextDate(`every ${WEEKDAYS[i]}`, named[1] ? today : addDays(today, -1));
  }
  const dm = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)$/.exec(w) ?? /^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?$/.exec(w)?.slice().reverse();
  if (dm) {
    const [d, mon] = /^\d/.test(dm[1]!) ? [Number(dm[1]), dm[2]!] : [Number(dm[0]), dm[1]!];
    const month = MONTHS.indexOf(mon.slice(0, 3));
    if (month < 0 || d < 1 || d > 31) return null;
    // The next one that exists: 3 Jan typed in December is next year's, 29 Feb the next leap year's.
    const iso = (y: number) => `${y}-${String(month + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const real = (y: number) => d <= new Date(Date.UTC(y, month + 1, 0)).getUTCDate();
    for (let year = Number(today.slice(0, 4)), n = 0; n < 8; year++, n++) if (real(year) && iso(year) >= today) return iso(year);
    return null;
  }
  return null;
}

/**
 * Reads a date, time and/or repeat off the end of a quick todo: "call mum tomorrow 6pm", "rates fri", "bins every
 * tuesday", "dentist on 3 nov at 2:30pm". Only the end of the text, so "read Monday's notes" stays as typed.
 */
export function parseQuick(input: string, today: string): { text: string; due?: string; time?: string; every?: string } {
  let text = input.replace(/\s+/g, " ").trim();
  let due: string | undefined;
  let time: string | undefined;
  let every: string | undefined;
  let tonight = false;
  const cut = (at: number) => text.slice(0, at).replace(/\s*,$/, "");
  for (let changed = true; changed; ) {
    changed = false;
    const t = !time && TAIL_TIME.exec(text);
    if (t && clock(t[1]!)) {
      time = clock(t[1]!)!;
      text = cut(t.index);
      changed = true;
      continue;
    }
    const e = !every && !due && TAIL_EVERY.exec(text);
    const rule = e && parseRule(e[1]!);
    // The first one is due today if the rule allows it ("every day", "every friday" on a Friday), and otherwise on the
    // soonest day it names: the interval ("every 2 weeks on friday") only counts from there.
    const first = rule && (rule.weekdays || rule.monthDays ? nextByRule({ ...rule, every: 1 }, addDays(today, -1)) : today);
    if (e && first) {
      every = e[1]!.toLowerCase();
      due = first;
      text = cut(e.index);
      changed = true;
      continue;
    }
    const d = !due && !every && TAIL_DATE.exec(text);
    if (d && day(d[1]!, today) && !EVERY_NTH.test(text.slice(0, d.index))) {
      due = day(d[1]!, today)!;
      tonight = /^tonight$/i.test(d[1]!);
      text = cut(d.index);
      changed = true;
    }
  }
  // Nothing left but the date ("tomorrow"): keep it all as the text.
  if (!text.trim()) return { text: input.trim() };
  // Only now: the time can come before it ("drinks 8pm tonight").
  if (tonight) time ??= "19:00";
  // A time alone ("call at 4pm") is today's.
  if (time && !due) due = today;
  return { text: text.trim(), due, time, every };
}

// ---------- recurrence ----------

const DAY_MS = 86_400_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const fromDayNumber = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => fromDayNumber(dayNumber(d) + n);

/** Whether a YYYY-MM-DD is a day the calendar has: 2026-02-31 matches the pattern but would roll over to March. */
export function realDate(d: string): boolean {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}
const clockTime = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate);

/** Month arithmetic the way Tasks (moment) does it: the 31st plus a month is the last day of a short month. */
function addMonths(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return first.toISOString().slice(0, 10);
}

/** A parsed Tasks rule. A `monthDays` entry counts from the end of the month when negative: -1 is the last. */
export type Rule = {
  unit: "day" | "week" | "month" | "year";
  every: number;
  /** Weeks only, 0 = Sunday. */
  weekdays?: number[];
  /** Months only: days of the month, or with `weekday` the nth such day ("the 2nd Friday"). Never a mix. */
  monthDays?: { nth: number; weekday?: number }[];
};

const LIST = /\s*(?:,|\band\b)\s*/;
/** "friday", or the short forms people type ("fri", "tues"); -1 for anything else. */
const weekdayIndex = (w: string) => (/^(?:mon|tues?|wed|thu(?:rs?)?|fri|sat|sun)$/.test(w) ? WEEKDAYS.findIndex((d) => d.startsWith(w.slice(0, 3))) : WEEKDAYS.indexOf(w));

/**
 * Reads a Tasks rule: "every week", "every 3 days", "every weekday", "every Monday, Thursday", "every 2 weeks on
 * Friday", "every month on the 1st", "every 3 months on the last Friday". Null for ones we don't understand.
 */
export function parseRule(rule: string): Rule | null {
  const r = rule.toLowerCase().replace(/^every\s+/, "").trim();
  const m = /^(?:(\d+)\s+)?(day|week|month|year)s?(?:\s+on\s+(?:the\s+)?(.+))?$/.exec(r);
  const every = Number(m?.[1] ?? 1);
  // A rule no calendar reaches ("every 99999999 days") isn't one: no next date, rather than an invalid one.
  if (every < 1 || every > 10_000) return null;
  const unit = m ? (m[2] as Rule["unit"]) : "week";
  if (m && !m[3]) return { unit, every };
  if (unit === "week") {
    const on = m ? m[3]! : r;
    const weekdays = /^weekdays?$/.test(on) ? [1, 2, 3, 4, 5] : on.split(LIST).map(weekdayIndex);
    return weekdays.includes(-1) ? null : { unit, every, weekdays };
  }
  if (unit !== "month") return null;
  const monthDays: { nth: number; weekday?: number }[] = [];
  for (const part of m![3]!.split(LIST)) {
    const p = /^(?:the\s+)?(?:(\d{1,2})(?:st|nd|rd|th))?\s*(last)?(?:\s+([a-z]+))?$/.exec(part);
    if (!p || (!p[1] && !p[2])) return null;
    const nth = Number(p[1] ?? 1) * (p[2] ? -1 : 1);
    const weekday = p[3] ? weekdayIndex(p[3]) : undefined;
    if (weekday === -1 || !nth || Math.abs(nth) > (weekday === undefined ? 31 : 5)) return null;
    monthDays.push({ nth, weekday });
  }
  // "The 1st and the last Friday" could mean two things, and an RRULE can't say either.
  if (monthDays.some((d) => (d.weekday === undefined) !== (monthDays[0]!.weekday === undefined))) return null;
  return { unit, every, monthDays };
}

/** The date after `from` for a Tasks rule, or null for rules we don't understand, which then just tick off without a next one. */
export function nextDate(rule: string, from: string): string | null {
  const r = parseRule(rule);
  return r && nextByRule(r, from);
}

function nextByRule({ unit, every, weekdays, monthDays }: Rule, from: string): string | null {
  if (!realDate(from)) return null;
  const real = (d: string) => (realDate(d) ? d : null);
  if (weekdays) {
    // The rest of this week (from Monday, as RRULE counts them), then the week the interval lands on.
    const today = dayNumber(from);
    const monday = today - ((new Date(today * DAY_MS).getUTCDay() + 6) % 7);
    for (const week of [monday, monday + 7 * every]) {
      for (let i = 0; i < 7; i++) if (week + i > today && weekdays.includes((i + 1) % 7)) return real(fromDayNumber(week + i));
    }
    return null;
  }
  if (monthDays) {
    // A month without the day (the 31st, a 5th Friday) is skipped, as Tasks does. Some never have it: every 12 months
    // from February on the 30th, so stop looking after a while.
    for (let i = 0, month = `${from.slice(0, 7)}-01`; i < 50 && realDate(month); i++, month = addMonths(month, every)) {
      const first = dayNumber(month);
      const length = dayNumber(addMonths(month, 1)) - first;
      const days = monthDays
        .map(({ nth, weekday }) => {
          const all = Array.from({ length }, (_, d) => first + d).filter((d) => weekday === undefined || new Date(d * DAY_MS).getUTCDay() === weekday);
          return all.at(nth > 0 ? nth - 1 : nth);
        })
        .filter((d) => d !== undefined && d > dayNumber(from)) as number[];
      if (days.length) return real(fromDayNumber(Math.min(...days)));
    }
    return null;
  }
  if (unit === "day" || unit === "week") return real(addDays(from, unit === "day" ? every : 7 * every));
  return real(addMonths(from, unit === "month" ? every : 12 * every));
}

/** The Tasks rule on a task line ("every week"), if it has one. */
export const repeatRule = (raw: string) => /🔁\uFE0F?\s*([^📅⏳🛫✅➕❌⏫🔼🔽🔺⏬🏁🆔⛔(^#]*)/u.exec(raw)?.[1]?.trim() || null;

/**
 * The next copy of a recurring task (`🔁 every week`), open again with its dates moved on, or null if it doesn't
 * recur. Like Tasks: the next date counts from the due date (else scheduled, else start), or from today with
 * "when done"; every other date on the line moves by the same number of days.
 */
export function nextOccurrence(raw: string, today: string): string | null {
  const m = TASK.exec(raw);
  if (!m) return null;
  const rest = m[4]!;
  const rule = repeatRule(raw);
  if (!rule) return null;
  const whenDone = /\s+when done$/i.test(rule);
  const base = [/📅\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u, /⏳\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u, /🛫\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u, /\(@(\d{4}-\d{2}-\d{2})/u]
    .map((re) => re.exec(rest)?.[1])
    .find(Boolean);
  const next = nextDate(rule.replace(/\s+when done$/i, ""), whenDone || !base ? today : base);
  if (!next) return null;
  if (base && !realDate(base)) return null;
  const shift = base ? dayNumber(next) - dayNumber(base) : 0;
  // A malformed date in hand-written markdown must not prevent ticking the original task.
  const dates = new RegExp(String.raw`([📅⏳🛫]\uFE0F?\s*|\(@)(${DATE})`, "gu");
  for (const match of rest.matchAll(dates)) {
    if (!realDate(match[2]!) || !realDate(addDays(match[2]!, shift))) return null;
  }
  const moved = rest
    .replace(new RegExp(String.raw`\s*[✅❌]\uFE0F?\s*${DATE}`, "gu"), "")
    .replace(dates, (_, mark: string, d: string) => mark + addDays(d, shift))
    // A block id (`^bins`) stays with the ticked line: two lines with one id would make links to it ambiguous.
    .replace(BLOCK_ID, "");
  return `${m[1]} ${m[3]}${moved}`;
}

type Row = Omit<Todo, "line"> & { line: number; path: string; note_title: string; mtime: number };

const toggleBody = z.object({
  path: z.string().min(1).max(1024),
  line: z.number().int().min(0),
  raw: z.string().max(10_000),
  done: z.boolean(),
  // Undoing a tick: the next copy of a recurring todo that tick added, to take back out.
  next: z.string().max(10_000).optional(),
  // The note's mtime in the list the client saw.
  mtime: z.number().optional(),
});
const editBody = z.object({
  path: z.string().min(1).max(1024),
  line: z.number().int().min(0),
  raw: z.string().max(10_000),
  text: z.string().trim().min(1).max(2000).optional(),
  due: isoDate.nullable().optional(),
  time: clockTime.nullable().optional(),
  status: z.enum(["open", "done", "cancelled"]).optional(),
});
const addBody = z.object({
  text: z.string().trim().min(1).max(2000),
  due: isoDate.optional(),
  time: clockTime.optional(),
  path: z.string().max(1024).optional(),
  // Read a date, time or repeat off the end of the text ("call mum tomorrow 6pm") when none is given.
  natural: z.boolean().optional(),
  // For a todo typed offline and sent later: adds it once however often it's sent, and "tomorrow" counts from `today`.
  client_id: z.string().max(100).optional(),
  today: isoDate.optional(),
  expected_subject: z.string().optional(),
});
/** The most the Todos list returns; `truncated` says when there were more, so a long list isn't mistaken for the whole one. */
export const TODO_LIMIT = 2000;
const listQuery = z.object({ view: z.enum(["open", "done", "all"]).default("open") });

export function todoRoutes(db: Database, vault: Vault, timeZone: string) {
  const app = new Hono<AuthEnv>();
  const today = () => localIso(new Date(), timeZone).slice(0, 10);
  // Private notes' todos are left out for assistants' and the extension's tokens, as the notes are.
  const shown = (c: Context<AuthEnv>) => (c.get("scope") === "full" ? "1" : "n.private = 0");

  app.get("/todos", (c) => {
    const q = listQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "invalid query" }, 400);
    const where = q.data.view === "open" ? "t.status = 'open'" : q.data.view === "done" ? "t.status != 'open'" : "1";
    // Open: dated first by date, then undated; within a day by priority, then newest note first.
    // Done: most recently finished first.
    const order =
      q.data.view === "open"
        ? "t.due IS NULL, t.due, t.priority, n.mtime DESC, t.path, t.line"
        : "t.done_on IS NULL, t.done_on DESC, n.mtime DESC, t.path, t.line";
    const rows = db
      .query<Row, []>(
        `SELECT t.path, t.line, t.raw, t.text, t.status, t.due, t.remind_at, t.done_on, t.priority, t.start, t.scheduled,
                n.title AS note_title, n.mtime
         FROM todos t JOIN notes n ON n.path = t.path WHERE ${where} AND ${shown(c)} ORDER BY ${order} LIMIT ${TODO_LIMIT + 1}`,
      )
      .all();
    const truncated = rows.length > TODO_LIMIT;
    return c.json({ todos: truncated ? rows.slice(0, TODO_LIMIT) : rows, today: today(), truncated });
  });

  // For the Todos tab's badge: open todos that are overdue or due today and have started.
  app.get("/todos/count", (c) => {
    const t = today();
    const row = db
      .query<{ overdue: number; today: number }, [string, string, string]>(
        `SELECT COALESCE(SUM(due < ?1), 0) AS overdue, COALESCE(SUM(due = ?2), 0) AS today FROM todos t JOIN notes n ON n.path = t.path
         WHERE status = 'open' AND due IS NOT NULL AND (start IS NULL OR start <= ?3) AND ${shown(c)}`,
      )
      .get(t, t, t);
    return c.json({ overdue: row?.overdue ?? 0, today: row?.today ?? 0 });
  });

  /**
   * Finds the line the client saw (where it was, or the same text alone elsewhere if the file moved on), lets `change`
   * rewrite the note's lines, and saves. `change` returns where the line ended up. Retries once if a save lands between
   * our read and write.
   */
  async function rewrite(path: string, line: number, raw: string, change: (lines: string[], at: number, cr: string, mtime: number) => number) {
    for (let attempt = 0; ; attempt++) {
      const note = await vault.read(path);
      const lines = note.content.split("\n");
      const strip = (l: string) => l.replace(/\r$/, "");
      let at = strip(lines[line] ?? "") === raw ? line : -1;
      if (at < 0) {
        const matches = lines.flatMap((l, i) => (strip(l) === raw ? [i] : []));
        if (matches.length !== 1) throw new VaultError(409, "todo changed; reload");
        at = matches[0]!;
      }
      at = change(lines, at, lines[at]!.endsWith("\r") ? "\r" : "", note.mtime);
      try {
        await vault.write(path, lines.join("\n"), note.hash);
        return { at, raw: strip(lines[at]!) };
      } catch (err) {
        if (err instanceof VaultError && err.status === 409 && attempt === 0) continue;
        throw err;
      }
    }
  }

  const fail = async (c: Context<AuthEnv>, err: unknown, path: string) => {
    if (!(err instanceof VaultError)) throw err;
    const moved = await vault.movedTo(path);
    return c.json({ error: err.message, ...(moved && { moved_to: moved }) }, err.status);
  };

  // The mark a ticked todo had, when it wasn't blank (`[/]`, in progress), by its note and the line it became: the line
  // doesn't say, and undoing the tick should put it back.
  const marks = new Map<string, string>();

  // Ticks one line. Ticking a recurring todo adds its next copy above it, as Tasks does.
  app.post("/todos/toggle", async (c) => {
    const body = toggleBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const { path, line, raw, done, next, mtime } = body.data;
    if (!TASK.test(raw)) return c.json({ error: "not a todo" }, 400);
    let added: string | null = null;
    try {
      const out = await rewrite(path, line, raw, (lines, at, cr, now) => {
        const open = parseTask(raw, at, timeZone)?.status === "open";
        const mark = done || open ? undefined : marks.get(`${path}\n${raw}`);
        const ticked = setDone(raw, done, today());
        lines[at] = (mark ? ticked.replace(TASK, (_, before, blank, after, rest) => before + mark + after + rest) : ticked) + cr;
        added = done && open ? nextOccurrence(raw, today()) : null;
        // With no date to move, the next copy is the same line in the same place: a tick sent twice would tick that too.
        // The first one left this same done line below it; without that, it's something else in the note that changed.
        if (added === raw && mtime !== undefined && mtime !== now && lines[at + 1] === lines[at]) throw new VaultError(409, "todo changed; reload");
        if (added) {
          lines.splice(at, 0, added + cr);
          return at + 1;
        }
        if (!done && next && at > 0 && lines[at - 1]!.replace(/\r$/, "") === next) {
          lines.splice(at - 1, 1);
          return at - 1;
        }
        return at;
      });
      if (done && parseTask(raw, 0, timeZone)?.status === "open") {
        const mark = TASK.exec(raw)![2]!;
        marks.delete(`${path}\n${out.raw}`);
        if (mark !== " ") marks.set(`${path}\n${out.raw}`, mark);
        if (marks.size > 500) marks.delete(marks.keys().next().value!);
      }
      const text = parseTask(out.raw, out.at, timeZone)?.text ?? "";
      vault.emit({ type: done ? "todo.done" : "todo.undone", path, text, source: "sink" });
      return c.json({ ok: true, line: out.at, raw: out.raw, ...(added ? { next: added } : {}) });
    } catch (err) {
      return fail(c, err, path);
    }
  });

  // Changes a todo's text, due date or reminder time (null clears) or status (to cancel one), leaving the rest alone.
  app.post("/todos/edit", async (c) => {
    const body = editBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const { path, line, raw, ...change } = body.data;
    if (!TASK.test(raw)) return c.json({ error: "not a todo" }, 400);
    try {
      const out = await rewrite(path, line, raw, (lines, at, cr) => {
        const { status, ...fields } = change;
        const edited = editTodo(raw, fields);
        lines[at] = (status ? setStatus(edited, status, today()) : edited) + cr;
        return at;
      });
      return c.json({ ok: true, line: out.at, raw: out.raw });
    } catch (err) {
      return fail(c, err, path);
    }
  });

  // Quick todo: appended to Todo.md (or another note), created if missing.
  app.post("/todos", async (c) => {
    const body = addBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid body" }, 400);
    const { path = TODO_FILE, natural, client_id, today: typedOn, expected_subject, ...given } = body.data;
    const refused = switched(c, expected_subject);
    if (refused) return refused;
    const { text, due, every, ...read }: { text: string; due?: string; time?: string; every?: string } =
      natural && !given.due ? parseQuick(given.text, typedOn ?? today()) : given;
    const time = given.time ?? read.time;
    if (time && !due) return c.json({ error: NO_DAY }, 400);
    const line = todoLine(text, due, time, every);
    const add = async () => {
      for (let attempt = 0; ; attempt++) {
        const note = await vault.read(path).catch((err) => {
          if (err instanceof VaultError && err.status === 404) return null;
          throw err;
        });
        const base = note ? note.content : "# Todo\n\n";
        const newline = base.includes("\r\n") ? "\r\n" : "\n";
        const content = `${base}${base.endsWith("\n") || !base ? "" : newline}${line}${newline}`;
        try {
          const saved = await vault.write(path, content, note?.hash ?? null);
          return { ok: true, path: saved.path, line: content.split("\n").length - 2, raw: line, due: due ?? null, time: time ?? null };
        } catch (err) {
          if (err instanceof VaultError && err.status === 409 && attempt === 0) continue;
          throw err;
        }
      }
    };
    try {
      return c.json(await once(db, client_id && `todo:${c.get("scope")}:${client_id}`, add), 201);
    } catch (err) {
      if (err instanceof VaultError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  return app;
}
