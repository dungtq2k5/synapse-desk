import { DAY_MS, zonedParts } from '@synapsedesk/contracts';

/**
 * The window a daily rollup job runs over.
 *
 * Shared because THREE jobs in two services need the identical semantics, and
 * the two ways to get this wrong are both silent:
 *
 *   - **A closed interval double-counts** every row landing exactly on a
 *     boundary. At second granularity that is rare enough to look like noise
 *     and frequent enough to matter over months.
 *   - **UTC bucketing splits a tenant's day.** A tenant at UTC+7 whose Monday
 *     starts at 17:00 Sunday UTC sees every daily figure spread across two rows,
 *     and no consumer can reassemble them.
 *
 * The bucketing itself happens in SQL (`(created_at AT TIME ZONE $tz)::date`).
 * This module owns the WINDOW and the validation.
 *
 * **A job widens the window with {@link wholeLocalDays} before it writes.** It
 * replaces whole days, so a window that starts or ends inside one would delete
 * that day and count back only a part of it.
 */

/** The default when a tenant has not set one. Wrong, and at least deterministic. */
export const DEFAULT_ROLLUP_TIMEZONE = 'UTC';

const HOUR_MS = 60 * 60 * 1000;

/** A half-open `[since, until)` instant range. */
export type RollupWindow = {
  since: Date;
  until: Date;
};

/**
 * Validates an IANA zone name, falling back to UTC.
 *
 * **Validated in the application rather than trusted to Postgres**, because an
 * unknown zone in `AT TIME ZONE` is a runtime ERROR that aborts the statement —
 * so one tenant with a typo'd timezone would fail the rollup for every tenant
 * in the same run. Falling back costs that tenant correct bucketing for a day;
 * throwing costs everyone their numbers.
 *
 * **`Intl` is the check, less one form it reads differently.** Measured against
 * Postgres's `AT TIME ZONE`, the two agree on IANA names in any case, links
 * (`US/Pacific`), `GMT`, `EST`, `EST5EDT` and `Etc/GMT+7`. They disagree on a
 * bare offset: `Intl` reads `+07:00` as UTC+7, Postgres as POSIX UTC-7, and
 * Postgres refuses `+0700` outright. So a name starting with a sign falls back.
 */
export function safeTimezone(timezone: string | null | undefined): string {
  if (!timezone || /^[+-]/.test(timezone)) return DEFAULT_ROLLUP_TIMEZONE;

  try {
    // Reading a moment in the zone is the check: `Intl` throws `RangeError` on
    // an unknown zone.
    zonedParts(0, timezone);

    return timezone;
  } catch {
    return DEFAULT_ROLLUP_TIMEZONE;
  }
}

/**
 * The window covering the `days` local days ending just before `now`.
 *
 * Deliberately generous: a day too many is recomputed to the same figures, and
 * a day too few is never corrected.
 */
export function trailingWindow(now: Date, days: number): RollupWindow {
  const until = new Date(now);
  const since = new Date(now);

  // The extra day absorbs every offset on earth (UTC-12 to UTC+14) without
  // needing to know the tenant's, which is what lets one window serve a run
  // that spans tenants in different zones.
  since.setUTCDate(since.getUTCDate() - (days + 1));

  return { since, until };
}

/**
 * The window for an explicit backfill over `[fromDay, toDay]` INCLUSIVE.
 *
 * Inclusive on both days because that is what an operator means by "backfill
 * March": excluding the last day is the off-by-one that makes a correction
 * quietly leave the day somebody was complaining about untouched.
 */
export function backfillWindow(fromDay: Date, toDay: Date): RollupWindow {
  const since = new Date(fromDay);
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - 1);

  const until = new Date(toDay);
  until.setUTCHours(0, 0, 0, 0);
  until.setUTCDate(until.getUTCDate() + 2);

  return { since, until };
}

/**
 * `window` widened to the whole days of `timezone` it touches: from the local
 * midnight at or before `since` to the one at or after `until`.
 *
 * A rollup deletes the days in `[since's day, until's day)` and counts the rows
 * in `[since, until)`. With both ends on a local midnight the two are the same
 * days.
 *
 * @param timezone one {@link safeTimezone} answered.
 * @example wholeLocalDays({ since: new Date('2026-03-06T02:00Z'), until }, 'Asia/Ho_Chi_Minh').since // 2026-03-05T17:00Z
 */
export function wholeLocalDays(
  { since, until }: RollupWindow,
  timezone: string,
): RollupWindow {
  /** The local date at an instant, as that date's UTC midnight. */
  const dateAt = (instant: number) => {
    const { year, month, day } = zonedParts(instant, timezone);
    return Date.UTC(year, month - 1, day);
  };
  /**
   * The first instant of a local date. Searched for, not computed from an
   * offset: where the clocks change at midnight the day starts at 01:00.
   */
  const startOf = (date: number) => {
    // Every zone's midnight is within UTC+14 and UTC-12 of UTC's.
    let before = date - 15 * HOUR_MS;
    let start = date + 14 * HOUR_MS;
    while (start - before > 1) {
      const middle = Math.floor((before + start) / 2);
      if (dateAt(middle) >= date) start = middle;
      else before = middle;
    }
    return new Date(start);
  };

  const lastDate = dateAt(until.getTime());
  const lastStart = startOf(lastDate);

  return {
    since: startOf(dateAt(since.getTime())),
    until: +lastStart === +until ? lastStart : startOf(lastDate + DAY_MS),
  };
}
