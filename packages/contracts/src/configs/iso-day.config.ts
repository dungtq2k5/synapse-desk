/** @file The one UTC calendar-day format everything writes and compares. */

/**
 * A date as its UTC calendar day, `YYYY-MM-DD`: what a `@db.Date` column and
 * every day-ranged query use, never a locale-formatted string.
 *
 * @example toIsoDay(new Date('2026-12-08T23:30:00Z')) // '2026-12-08'
 */
export function toIsoDay(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/** A day in milliseconds: UTC days, so none is longer for a clock change. */
export const DAY_MS = 24 * 60 * 60 * 1000;
