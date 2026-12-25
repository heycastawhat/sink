/** The user's wall clock: notes, todos and emails are dated in their zone, not the container's (UTC). */

// Making a formatter takes far longer than using one, and a note can hold a thousand dated todos.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = locale + options.timeZone;
  if (!formatters.has(key)) formatters.set(key, new Intl.DateTimeFormat(locale, options));
  return formatters.get(key)!;
}

export function utcOffset(at: Date, timeZone: string): string {
  const name = formatter("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName")?.value;
  const m = name?.match(/GMT([+-]\d{2}:\d{2})/);
  return m ? m[1]! : "+00:00";
}

/** Local ISO time with offset, e.g. 2026-10-29T17:12:00+13:00. */
export function localIso(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    formatter("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${utcOffset(at, timeZone)}`;
}

/**
 * Epoch ms for a date or date-time the user wrote. Date-only ("2026-10-30") means 9am that day;
 * a time with no zone is the user's local time.
 */
export function localTime(raw: string, timeZone: string): number | null {
  let value = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T09:00:00` : raw;
  if (/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(value)) {
    const guess = Date.parse(`${value}Z`);
    if (Number.isNaN(guess)) return null;
    // The offset at the wall-clock time read as UTC is off by the zone's own offset, wrong for the hours either
    // side of a daylight saving change; the offset at the instant that first guess gives is right.
    const offsetMs = (at: number) => -Date.parse(`1970-01-01T00:00:00${utcOffset(new Date(at), timeZone)}`);
    const at = guess - offsetMs(guess - offsetMs(guess));
    // A time the clocks skip going forward has no right offset. It means as long after the change as it says, so an
    // hour later on the clock (2:30 is 3:30): the later of the two readings.
    return Math.max(at, offsetMs(at) === guess - at ? at : guess - offsetMs(at));
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}
