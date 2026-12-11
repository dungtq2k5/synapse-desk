import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { AnalyticsGranularity } from '@synapsedesk/contracts';
import {
  bucketKey,
  granularityOf,
  inclusiveDays,
  newestComputedAt,
  parseAnalyticsRange,
  parseDay,
  toMeanWire,
  toRateWire,
} from './analytics-range';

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

describe('the analytics range helpers', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

  it('**buckets a day by DAY, by the Monday of its WEEK, and by the first of its MONTH**', () => {
    expect(bucketKey(day('2026-03-04'), AnalyticsGranularity.DAY)).toBe(
      '2026-03-04',
    );
    // 4 March 2026 is a Wednesday; its week starts Monday 2 March.
    expect(bucketKey(day('2026-03-04'), AnalyticsGranularity.WEEK)).toBe(
      '2026-03-02',
    );
    // A Sunday belongs to the week that began the Monday before it.
    expect(bucketKey(day('2026-03-08'), AnalyticsGranularity.WEEK)).toBe(
      '2026-03-02',
    );
    expect(bucketKey(day('2026-03-02'), AnalyticsGranularity.WEEK)).toBe(
      '2026-03-02',
    );
    expect(bucketKey(day('2026-03-31'), AnalyticsGranularity.MONTH)).toBe(
      '2026-03-01',
    );
  });

  it('reads a granularity by name, and an unknown or absent one as DAY', () => {
    expect(granularityOf(String(AnalyticsGranularity.WEEK))).toBe(
      AnalyticsGranularity.WEEK,
    );
    expect(granularityOf(String(AnalyticsGranularity.MONTH))).toBe(
      AnalyticsGranularity.MONTH,
    );
    expect(granularityOf('FORTNIGHT')).toBe(AnalyticsGranularity.DAY);
    expect(granularityOf(undefined)).toBe(AnalyticsGranularity.DAY);
  });

  it('**counts a range inclusively**: one day is 1, a week is 7', () => {
    expect(inclusiveDays(day('2026-03-02'), day('2026-03-02'))).toBe(1);
    expect(inclusiveDays(day('2026-03-02'), day('2026-03-08'))).toBe(7);
  });

  it('refuses an inverted range, and names both numbers when it is too long', () => {
    expect(
      refusal(() => parseAnalyticsRange('2026-03-02', '2026-03-01', 30)),
    ).toEqual([status.INVALID_ARGUMENT, '`from` must not be after `to`']);
    expect(
      refusal(() => parseAnalyticsRange('2026-03-01', '2026-03-31', 30)),
    ).toEqual([status.INVALID_ARGUMENT, 'Range is 31 days; the maximum is 30']);
    expect(parseAnalyticsRange('2026-03-01', '2026-03-01', 1)).toEqual({
      from: day('2026-03-01'),
      to: day('2026-03-01'),
    });
  });

  it('**a null rate or mean goes on the wire as absent**, never as zero', () => {
    expect(toRateWire({ rate: null, numerator: 0, denominator: 0 })).toEqual({
      rate: undefined,
      numerator: 0,
      denominator: 0,
    });
    expect(toRateWire({ rate: 0.5, numerator: 1, denominator: 2 })).toEqual({
      rate: 0.5,
      numerator: 1,
      denominator: 2,
    });
    expect(toMeanWire({ mean: null, count: 0 })).toEqual({
      mean: undefined,
      count: 0,
    });
    expect(toMeanWire({ mean: 0, count: 3 })).toEqual({ mean: 0, count: 3 });
  });

  it('**the newest computedAt wins**, wherever it sits; none for no rows', () => {
    const at = (iso: string) => ({ computedAt: new Date(iso) });
    expect(newestComputedAt([])).toBeUndefined();
    expect(
      newestComputedAt([
        at('2026-03-01T01:00:00Z'),
        at('2026-03-03T01:00:00Z'),
        at('2026-03-02T01:00:00Z'),
      ]),
    ).toEqual(new Date('2026-03-03T01:00:00Z'));
    expect(
      newestComputedAt([
        at('2026-03-05T01:00:00Z'),
        at('2026-03-01T01:00:00Z'),
      ]),
    ).toEqual(new Date('2026-03-05T01:00:00Z'));
  });
});
