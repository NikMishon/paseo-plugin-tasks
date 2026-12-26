import type { WorkHours } from "./config";

function parts(now: number, timeZone: string): Record<string, string> {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  return Object.fromEntries(formatter.formatToParts(new Date(now)).map((part) => [part.type, part.value]));
}

// Calendar day (YYYY-MM-DD) in the chain's time zone: daily limits reset here.
export function dayKey(at: number | string, timeZone = "UTC"): string {
  const p = parts(typeof at === "string" ? Date.parse(at) : at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function inWorkHours(now: number, hours: WorkHours | null): boolean {
  if (!hours) return true;
  const p = parts(now, hours.timezone);
  const day = WEEKDAYS[p.weekday!] ?? 0;
  if (!hours.days.includes(day)) return false;
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  const from = toMinutes(hours.from);
  const to = toMinutes(hours.to);
  // A window like 22:00–06:00 wraps past midnight.
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

// Wall clock HH:MM in the chain's time zone, for feed lines.
export function clock(at: number | string, timeZone = "UTC"): string {
  const p = parts(typeof at === "string" ? Date.parse(at) : at, timeZone);
  return `${p.hour}:${p.minute}`;
}
