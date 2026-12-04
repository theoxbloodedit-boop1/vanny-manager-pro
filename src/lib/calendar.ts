export type CalendarPeriod = "day" | "week" | "month" | "year" | "all";

function localParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (key: string) => Number(parts.find((p) => p.type === key)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Convert a wall-clock calendar date in an IANA timezone to its UTC instant. */
function zonedMidnight(year: number, month: number, day: number, timeZone: string): Date {
  let guess = Date.UTC(year, month - 1, day);
  const targetWallMs = Date.UTC(year, month - 1, day);
  // Iteratively correct the timezone offset, including DST transitions.
  for (let i = 0; i < 4; i++) {
    const p = localParts(new Date(guess), timeZone);
    const actualWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const correction = targetWallMs - actualWallMs;
    guess += correction;
    if (correction === 0) break;
  }
  return new Date(guess);
}

export function calendarPeriodStart(period: CalendarPeriod, timeZone: string, now = new Date()): Date | null {
  if (period === "all") return null;
  const current = localParts(now, timeZone);
  const { year } = current;
  let { month, day } = current;
  if (period === "week") {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    day -= weekday === 0 ? 6 : weekday - 1;
  } else if (period === "month") {
    day = 1;
  } else if (period === "year") {
    month = 1;
    day = 1;
  }
  const normalized = new Date(Date.UTC(year, month - 1, day));
  return zonedMidnight(normalized.getUTCFullYear(), normalized.getUTCMonth() + 1, normalized.getUTCDate(), timeZone);
}
