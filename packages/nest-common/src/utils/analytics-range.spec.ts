import { parseAnalyticsRange } from './analytics-range';

describe('parseAnalyticsRange', () => {
  it('3b. **the shared parser actually BOUNDS** — behavior, not a substring', () => {
    // repo-guards' analytics-window rows prove both services call this
    // function; they cannot prove it does anything. A scan cannot either:
    // measured, `if (false && days > maxRangeDays)` still contains the pattern
    // a source check looks for. So this one runs it.
    //
    // Both services inherit exactly this, which is the point of them sharing it.
    expect(() => parseAnalyticsRange('2026-01-01', '2026-03-01', 30)).toThrow(
      /maximum is 30/,
    );

    // The boundary is INCLUSIVE: a 30-day window admits a 30-day range.
    expect(parseAnalyticsRange('2026-01-01', '2026-01-30', 30)).toEqual({
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-01-30T00:00:00.000Z'),
    });

    // An inverted range is refused before the window is even considered.
    expect(() => parseAnalyticsRange('2026-03-01', '2026-01-01', 400)).toThrow(
      /must not be after/,
    );

    // And a malformed day names WHICH field, so a caller who sent `01/02/2026`
    // is not left guessing.
    expect(() => parseAnalyticsRange('01/02/2026', '2026-01-02', 400)).toThrow(
      /`from`/,
    );
  });
});
