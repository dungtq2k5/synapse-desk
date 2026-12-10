/**
 * How a date and a time are written for a person: the one place that says so.
 *
 * Every date or time the product shows (the web, the app, an email, a server's
 * sentence) is written by a function here, in `DISPLAY_LOCALE`. Change a
 * function and the display changes everywhere; a repo guard keeps formatters
 * from being written anywhere else. Machine formats (ISO in the API, CSV
 * cells, file names, logs) don't come through here.
 *
 * Each function takes a moment (a `Date`, an ISO string or epoch
 * milliseconds) and an optional IANA time zone; without one, the runtime's.
 */

/** The locale every date and time is written in. */
export const DISPLAY_LOCALE = 'en-US';

/** A moment as the functions below take it. */
export type Moment = Date | string | number;

const toDate = (moment: Moment): Date =>
  moment instanceof Date ? moment : new Date(moment);

const writer =
  (options: Intl.DateTimeFormatOptions) =>
  (moment: Moment, timeZone?: string): string =>
    new Intl.DateTimeFormat(DISPLAY_LOCALE, { ...options, timeZone }).format(
      toDate(moment),
    );

const DATE: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
};
const TIME: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };

/** @example dateText('2026-10-21T12:00:00Z', 'UTC') // 'Oct 21, 2026' */
export const dateText = writer(DATE);

/** A day without its year. @example shortDayText('2026-09-20T12:00:00Z', 'UTC') // 'Sep 20' */
export const shortDayText = writer({ month: 'short', day: 'numeric' });

/** A day with its month in full, as a screen reader hears one. @example longDateText('2026-10-21T12:00:00Z', 'UTC') // 'October 21, 2026' */
export const longDateText = writer({
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});

/** @example timeText('2026-10-21T09:12:00Z', 'UTC') // '9:12 AM' */
export const timeText = writer(TIME);

/** @example dateTimeText('2026-10-21T09:12:00Z', 'UTC') // 'Oct 21, 2026, 9:12 AM' */
export const dateTimeText = writer({ ...DATE, ...TIME });

/**
 * With its seconds, for where the exact moment is the point (the audit log's
 * detail).
 *
 * @example dateTimeSecondsText('2026-10-02T09:12:34Z', 'UTC') // 'Oct 2, 2026, 9:12:34 AM'
 */
export const dateTimeSecondsText = writer({
  ...DATE,
  ...TIME,
  second: '2-digit',
});

/**
 * A moment in full with its weekday and the zone it is written in, as a
 * sentence that promises a time names it (the lock notice).
 *
 * @example weekdayDateTimeText('2026-10-02T09:12:00Z', 'Asia/Ho_Chi_Minh') // 'Friday, October 2, 2026 at 4:12 PM GMT+7'
 */
export const weekdayDateTimeText = writer({
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
  ...TIME,
  timeZoneName: 'short',
});

/**
 * A month and its year, short on an axis and long in a title.
 *
 * @example monthYearText('2026-09-01T00:00:00Z', 'short', 'UTC') // 'Sep 2026'
 * @example monthYearText('2026-09-01T00:00:00Z', 'long', 'UTC') // 'September 2026'
 */
export function monthYearText(
  moment: Moment,
  month: 'short' | 'long',
  timeZone?: string,
): string {
  return writer({ month, year: 'numeric' })(moment, timeZone);
}

/**
 * Two days as one range, the shared parts written once.
 *
 * @example dateRangeText('2026-10-01T12:00:00Z', '2026-10-21T12:00:00Z', 'UTC') // 'Oct 1 – 21, 2026'
 * @example dateRangeText('2026-09-28T12:00:00Z', '2026-10-04T12:00:00Z', 'UTC') // 'Sep 28 – Oct 4, 2026'
 * @example dateRangeText('2025-12-20T12:00:00Z', '2026-01-04T12:00:00Z', 'UTC') // 'Dec 20, 2025 – Jan 4, 2026'
 */
export function dateRangeText(
  from: Moment,
  to: Moment,
  timeZone?: string,
): string {
  return new Intl.DateTimeFormat(DISPLAY_LOCALE, {
    ...DATE,
    timeZone,
  }).formatRange(toDate(from), toDate(to));
}

/**
 * Two days as one range without the year, which it adds only when the days
 * fall in different years.
 *
 * @example dayRangeText('2026-10-08T12:00:00Z', '2026-10-09T12:00:00Z', 'UTC') // 'Oct 8 – 9'
 * @example dayRangeText('2026-09-30T12:00:00Z', '2026-10-02T12:00:00Z', 'UTC') // 'Sep 30 – Oct 2'
 */
export function dayRangeText(
  from: Moment,
  to: Moment,
  timeZone?: string,
): string {
  return new Intl.DateTimeFormat(DISPLAY_LOCALE, {
    month: 'short',
    day: 'numeric',
    timeZone,
  }).formatRange(toDate(from), toDate(to));
}

/** A moment's calendar and clock in a zone, as numbers. */
export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

/**
 * A moment's parts as a zone's calendar and clock read it: for comparing days
 * or offsets, never for display. Throws `RangeError` on a zone `Intl` doesn't
 * know.
 *
 * @example zonedParts('2026-10-12T23:30:00Z', 'Asia/Ho_Chi_Minh') // { year: 2026, month: 10, day: 13, hour: 6, minute: 30, second: 0 }
 */
export function zonedParts(moment: Moment, timeZone?: string): ZonedParts {
  const parts = new Intl.DateTimeFormat(DISPLAY_LOCALE, {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(toDate(moment));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}
