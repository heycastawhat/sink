import { Hono } from "hono";
import type { Auth } from "../auth";
import type { Space } from "../users";
import { localIso, utcOffset } from "../time";
import { REMINDER, parseRule, realDate, repeatRule } from "../todos";

type Row = { path: string; raw: string; text: string; due: string | null; remind_at: number | null; note_title: string; mtime: number };

const FREQ = { day: "DAILY", week: "WEEKLY", month: "MONTHLY", year: "YEARLY" } as const;
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
// A todo with a reminder time has no length of its own; half an hour keeps it visible in a day view.
const EVENT_LENGTH = "PT30M";

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

/** Text values escape backslash, semicolon, comma and newlines (RFC 5545 §3.3.11). */
const escape = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** Lines are at most 75 octets; longer ones continue on the next line after a space. Never splits a character. */
function fold(line: string) {
  const parts: string[] = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > (parts.length ? 74 : 75)) {
      parts.push(cur);
      cur = "";
      size = 0;
    }
    cur += ch;
    size += n;
  }
  return [...parts, cur].join("\r\n ");
}

/** A Tasks rule as an RRULE, or null for the ones that can't be written as one ("when done", the 31st of each month). */
function rrule(raw: string, due: string, date: string): string | null {
  const r = parseRule(repeatRule(raw) ?? "");
  if (!r) return null;
  // The rule is about the due date; a reminder on another day keeps its distance from that, which an RRULE can't say.
  if (date !== due && (r.weekdays || r.unit === "month" || r.unit === "year")) return null;
  const freq = `FREQ=${FREQ[r.unit]}${r.every > 1 ? `;INTERVAL=${r.every}` : ""}`;
  if (r.weekdays) return `${freq};BYDAY=${r.weekdays.map((d) => DAYS[d]).join(",")}`;
  if (r.monthDays) {
    const byDay = r.monthDays[0]!.weekday !== undefined;
    return `${freq};${byDay ? "BYDAY" : "BYMONTHDAY"}=${r.monthDays.map((d) => `${d.nth}${byDay ? DAYS[d.weekday!] : ""}`).join(",")}`;
  }
  // Tasks clamps to the month's last day; RRULE would skip short months.
  if ((r.unit === "month" && Number(due.slice(8)) > 28) || (r.unit === "year" && due.endsWith("-02-29"))) return null;
  return freq;
}

const HOUR = 3_600_000;

/**
 * The zone's clock changes, which a TZID needs beside it: strict calendar apps read a time in an undefined zone as
 * UTC or refuse the feed. Intl has no rules to copy, so each change around now is listed; repeats run on for years.
 */
function vtimezone(timeZone: string): string[] {
  const offset = (ms: number) => utcOffset(new Date(ms), timeZone).replace(":", "");
  const observance = (kind: string, start: string, from: string, to: string) => [`BEGIN:${kind}`, `DTSTART:${start}`, `TZOFFSETFROM:${from}`, `TZOFFSETTO:${to}`, `END:${kind}`];
  const year = new Date().getUTCFullYear();
  let at = Date.UTC(year - 2, 0, 1);
  const end = Date.UTC(year + 10, 0, 1);
  const lines = observance("STANDARD", "19700101T000000", offset(at), offset(at));
  for (const step = 7 * 24 * HOUR; at < end; at += step) {
    const from = offset(at);
    const to = offset(at + step);
    if (from === to) continue;
    let [before, after] = [at, at + step];
    while (after - before > 60_000) {
      const mid = Math.floor((before + after) / 120_000) * 60_000;
      if (offset(mid) === from) before = mid;
      else after = mid;
    }
    // The change is written in the clock time it happens at, before it.
    const start = new Date(Date.parse(`${new Date(after).toISOString().slice(0, 19)}${from.startsWith("-") ? "+" : "-"}${from.slice(1, 3)}:${from.slice(3)}`));
    lines.push(...observance(Number(to) > Number(from) ? "DAYLIGHT" : "STANDARD", start.toISOString().slice(0, 19).replace(/[-:]/g, ""), from, to));
  }
  return ["BEGIN:VTIMEZONE", `TZID:${timeZone}`, ...lines, "END:VTIMEZONE"];
}

/** Open todos with a date or reminder as an iCalendar feed: all-day events, or timed ones (with an alarm) when they have a reminder time. */
export function icsFeed(rows: Row[], timeZone: string): string {
  const stamp = (ms: number) => localIso(new Date(ms), timeZone).slice(0, 19).replace(/[-:]/g, "");
  const at = (name: string, ms: number) => (timeZone === "UTC" ? `${name}:${stamp(ms)}Z` : `${name};TZID=${timeZone}:${stamp(ms)}`);
  const seen = new Map<string, number>();
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Sink//Todos//EN", "CALSCALE:GREGORIAN", "X-WR-CALNAME:Sink todos", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"];
  if (timeZone !== "UTC") lines.push(`X-WR-TIMEZONE:${timeZone}`, ...vtimezone(timeZone));
  for (const t of rows) {
    // Lines move when a note is edited, so the id comes from where the todo lives and what it says; dates stay out of it
    // so moving one updates its event. Identical todos in one note get a counter.
    const key = sha(`${t.path}\n${t.text}`).slice(0, 24);
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const reminder = REMINDER.exec(t.raw);
    const timed = !!reminder?.[2] && t.remind_at !== null;
    // A day no month has, typed by hand (2026-02-31), would make the whole feed invalid.
    if (!timed && !realDate(t.due!)) continue;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${key}${n ? `-${n}` : ""}@sink`,
      `DTSTAMP:${new Date(t.mtime).toISOString().replace(/[-:]|\.\d{3}/g, "")}`,
      ...(timed ? [at("DTSTART", t.remind_at!), `DURATION:${EVENT_LENGTH}`] : [`DTSTART;VALUE=DATE:${t.due!.replaceAll("-", "")}`]),
      `SUMMARY:${escape(t.text)}`,
      `DESCRIPTION:${escape(`From ${t.note_title}`)}`,
    );
    const rule = rrule(t.raw, t.due!, timed ? reminder![1]! : t.due!);
    if (rule) lines.push(`RRULE:${rule}`);
    if (timed) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escape(t.text)}`, "TRIGGER:PT0S", "END:VALARM");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}

/**
 * The private feed calendar apps subscribe to: /api/calendar/<token>.ics. The token (a `calendar`-scope token, which
 * nothing else accepts) picks the account and so its vault; anything else is a plain 404.
 */
export function calendarRoutes(auth: Auth, spaceOf: (subject: string) => Space, timeZone: string) {
  const app = new Hono();
  app.get("/:file{.+\\.ics}", (c) => {
    const subject = auth.calendarSubject(c.req.param("file").slice(0, -4));
    if (subject === null) return c.json({ error: "not found" }, 404);
    const rows = spaceOf(subject)
      .db.query<Row, []>(
        `SELECT t.path, t.raw, t.text, t.due, t.remind_at, n.title AS note_title, n.mtime
         FROM todos t JOIN notes n ON n.path = t.path
         WHERE t.status = 'open' AND (t.due IS NOT NULL OR t.remind_at IS NOT NULL) ORDER BY t.path, t.line`,
      )
      .all();
    return c.body(icsFeed(rows, timeZone), 200, {
      "content-type": "text/calendar; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
    });
  });
  return app;
}
