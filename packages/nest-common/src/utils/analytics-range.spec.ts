import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { parseAnalyticsRange, parseDay } from './analytics-range';

/** The refusal `run` throws, as `[code, message]`. */
function refusal(run: () => unknown): [number, string] | 'returned' {
  try {
    run();
    return 'returned';
  } catch (error) {
    const { code, message } = (error as RpcException).getError() as {
      code: number;
      message: string;
    };
    return [code, message];
  }
}

describe('parseDay', () => {
  it('is that day at UTC midnight, 29 February of a leap year included', () => {
    expect(parseDay('2026-03-02', 'from')).toEqual(
      new Date('2026-03-02T00:00:00.000Z'),
    );
    expect(parseDay('2024-02-29', 'from')).toEqual(
      new Date('2024-02-29T00:00:00.000Z'),
    );
  });

  it.each(['2026-02-30', '2026-02-31', '2026-04-31', '2026-02-29'])(
    '**refuses %s, a day the calendar lacks**, rather than reading it as the next month',
    (value) => {
      expect(refusal(() => parseDay(value, 'to'))).toEqual([
        status.INVALID_ARGUMENT,
        '`to` is not a real date',
      ]);
    },
  );

  it('refuses a month that does not exist the same way', () => {
    expect(refusal(() => parseDay('2026-13-01', 'from'))).toEqual([
      status.INVALID_ARGUMENT,
      '`from` is not a real date',
    ]);
  });

  it.each(['2026-3-2', '2026-03-02T00:00:00Z', '', 'today'])(
    'refuses %j, not YYYY-MM-DD, naming the field',
    (value) => {
      expect(refusal(() => parseDay(value, 'from'))).toEqual([
        status.INVALID_ARGUMENT,
        '`from` must be YYYY-MM-DD',
      ]);
    },
  );
});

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
