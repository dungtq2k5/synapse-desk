import {
  dateText,
  dateTimeSecondsText,
  dateTimeText,
  longDateText,
  monthYearText,
  dateRangeText,
  dayRangeText,
  shortDayText,
  timeText,
  weekdayDateTimeText,
  zonedParts,
} from './date-text.config';

// `Intl` writes a thin space (U+2009) on each side of a range's en dash.
const DASH = ' – ';

describe('how a date and a time are written', () => {
  const MOMENT = '2026-10-02T09:12:34Z';

  it('**month first, 12-hour, no seconds unless asked**', () => {
    expect(dateText(MOMENT, 'UTC')).toBe('Oct 2, 2026');
    expect(shortDayText(MOMENT, 'UTC')).toBe('Oct 2');
    expect(longDateText(MOMENT, 'UTC')).toBe('October 2, 2026');
    expect(timeText(MOMENT, 'UTC')).toBe('9:12 AM');
    expect(timeText('2026-10-02T21:05:00Z', 'UTC')).toBe('9:05 PM');
    expect(dateTimeText(MOMENT, 'UTC')).toBe('Oct 2, 2026, 9:12 AM');
    expect(dateTimeSecondsText(MOMENT, 'UTC')).toBe('Oct 2, 2026, 9:12:34 AM');
  });

  it('writes September as "Sep", short and long', () => {
    expect(shortDayText('2026-09-20T12:00:00Z', 'UTC')).toBe('Sep 20');
    expect(monthYearText('2026-09-01T00:00:00Z', 'short', 'UTC')).toBe(
      'Sep 2026',
    );
    expect(monthYearText('2026-09-01T00:00:00Z', 'long', 'UTC')).toBe(
      'September 2026',
    );
  });

  it('**a range writes the parts two days share once**', () => {
    expect(
      dateRangeText('2026-10-01T12:00:00Z', '2026-10-21T12:00:00Z', 'UTC'),
    ).toBe(`Oct 1${DASH}21, 2026`);
    expect(
      dateRangeText('2026-09-28T12:00:00Z', '2026-10-04T12:00:00Z', 'UTC'),
    ).toBe(`Sep 28${DASH}Oct 4, 2026`);
    expect(
      dateRangeText('2025-12-20T12:00:00Z', '2026-01-04T12:00:00Z', 'UTC'),
    ).toBe(`Dec 20, 2025${DASH}Jan 4, 2026`);
    expect(
      dateRangeText('2026-10-04T08:00:00Z', '2026-10-04T20:00:00Z', 'UTC'),
    ).toBe('Oct 4, 2026');
  });

  it('**a range without the year adds it only across years**', () => {
    expect(
      dayRangeText('2026-10-08T12:00:00Z', '2026-10-09T12:00:00Z', 'UTC'),
    ).toBe(`Oct 8${DASH}9`);
    expect(
      dayRangeText('2026-09-30T12:00:00Z', '2026-10-02T12:00:00Z', 'UTC'),
    ).toBe(`Sep 30${DASH}Oct 2`);
    expect(
      dayRangeText('2025-12-30T12:00:00Z', '2026-01-02T12:00:00Z', 'UTC'),
    ).toBe(`Dec 30, 2025${DASH}Jan 2, 2026`);
  });

  it('**names the weekday and the zone when a sentence promises a time**', () => {
    expect(
      weekdayDateTimeText('2026-10-02T09:12:00Z', 'Asia/Ho_Chi_Minh'),
    ).toBe('Friday, October 2, 2026 at 4:12 PM GMT+7');
    expect(weekdayDateTimeText('2026-10-02T09:12:00Z', 'UTC')).toBe(
      'Friday, October 2, 2026 at 9:12 AM UTC',
    );
  });

  it('writes a moment in the zone it is given', () => {
    expect(dateTimeText('2026-10-12T23:30:00Z', 'Asia/Ho_Chi_Minh')).toBe(
      'Oct 13, 2026, 6:30 AM',
    );
  });

  it('**reads a moment’s parts in a zone, midnight as hour 0**', () => {
    expect(zonedParts('2026-10-12T23:30:00Z', 'Asia/Ho_Chi_Minh')).toEqual({
      year: 2026,
      month: 10,
      day: 13,
      hour: 6,
      minute: 30,
      second: 0,
    });
    expect(zonedParts('2026-10-13T00:00:05Z', 'UTC').hour).toBe(0);
    expect(() => zonedParts(0, 'Not/AZone')).toThrow(RangeError);
  });
});
