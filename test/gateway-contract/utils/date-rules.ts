/**
 * @file What the gateway's calendar-day validator does with a value, measured on it and
 * shared by the specs that hold a date field to it.
 */

export type Rule = { accepted: string[]; refused: string[] };

/**
 * `@PublishedIsoDay()`: `YYYY-MM-DD` and a day the calendar has, so a timestamp,
 * the basic form, a week or ordinal date and a date that does not exist are refused.
 */
export const DAY: Rule = {
  accepted: ['2026-01-01', '2024-02-29'],
  refused: [
    'not-a-date',
    '2026-02-30',
    '2026-01-01T00:00:00Z',
    '2026-01-01 00:00',
    '20260101',
    '2026-W01',
    '2026-001',
    '2026-1-1',
    ' 2026-01-01',
    '',
  ],
};
