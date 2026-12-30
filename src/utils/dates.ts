export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const addMs = (date: Date, ms: number) => new Date(date.getTime() + ms);
export const addHours = (date: Date, hours: number) => addMs(date, hours * HOUR);
export const addDays = (date: Date, days: number) => addMs(date, days * DAY);

export function startOfMonthUtc(date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function startOfYearUtc(date = new Date()): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
}

/** Next given weekday (0=Sun … 6=Sat) strictly after `from`, at 00:00 UTC. */
export function nextWeekdayUtc(weekday: number, from = new Date()): Date {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const diff = (weekday - d.getUTCDay() + 7) % 7 || 7;
  return addDays(d, diff);
}

/** Monday 00:00 UTC of the week containing `date`. */
export function startOfWeekUtc(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const diff = (d.getUTCDay() + 6) % 7;
  return addDays(d, -diff);
}
