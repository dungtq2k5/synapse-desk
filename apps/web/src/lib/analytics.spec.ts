import { AI_GENERATION_PURPOSES } from '@synapsedesk/contracts';
import {
  PURPOSE_WORDS,
  breakdown,
  change,
  direction,
  durationUnit,
  longDay,
  periodTitle,
  purposeWords,
  todayIso,
  valuesFor,
  daysText,
  duration,
  periodLabel,
  periods,
  presets,
  previousWindow,
  rangeText,
  rateText,
  readFilters,
  spanDays,
  writeFilters,
} from './analytics';

const TODAY = '2026-10-19';

describe('the filters in the address', () => {
  it('a missing range is the last 30 days, or the limit when shorter', () => {
    expect(readFilters(new URLSearchParams(), 180, TODAY).filters).toEqual({
      from: '2026-09-20',
      to: TODAY,
      department: null,
      by: 'DAY',
    });
    expect(readFilters(new URLSearchParams(), 7, TODAY).filters.from).toBe(
      '2026-10-13',
    );
  });

  it('a range longer than the plan keeps its end and says it was clamped', () => {
    const params = new URLSearchParams({
      from: '2026-06-01',
      to: '2026-10-19',
    });
    expect(readFilters(params, 30, TODAY)).toEqual({
      filters: expect.objectContaining({
        from: '2026-09-20',
        to: '2026-10-19',
      }),
      clamped: true,
    });
  });

  it('a broken or inverted range is the default, unclamped', () => {
    for (const range of [
      { from: 'yesterday', to: TODAY },
      { from: '2026-10-19', to: '2026-10-01' },
      { from: '2026-02-30', to: '2026-03-01' },
    ]) {
      const { filters, clamped } = readFilters(
        new URLSearchParams(range),
        180,
        TODAY,
      );
      expect([filters.from, clamped]).toEqual(['2026-09-20', false]);
    }
  });

  it('round-trips, leaving defaults out', () => {
    const filters = {
      from: '2026-09-20',
      to: TODAY,
      department: 'd-1',
      by: 'WEEK' as const,
    };
    const query = writeFilters(filters);
    expect(query).toBe('from=2026-09-20&to=2026-10-19&department=d-1&by=week');
    expect(readFilters(new URLSearchParams(query), 180, TODAY).filters).toEqual(
      filters,
    );
    expect(writeFilters({ ...filters, department: null, by: 'DAY' })).toBe(
      'from=2026-09-20&to=2026-10-19',
    );
  });
});

describe('days', () => {
  it('counts both ends, and the previous window is as long', () => {
    expect(spanDays('2026-09-20', TODAY)).toBe(30);
    expect(previousWindow('2026-09-20', TODAY)).toEqual({
      from: '2026-08-21',
      to: '2026-09-19',
    });
  });

  it('presets past the plan are locked', () => {
    expect(
      presets(TODAY, 30).map((preset) => [
        preset.label,
        preset.days,
        preset.locked,
      ]),
    ).toEqual([
      ['Last 7 days', 7, false],
      ['Last 30 days', 30, false],
      ['Last 90 days', 90, true],
      ['Last 180 days', 180, true],
      ['This month', 19, false],
      ['Last month', 30, false],
    ]);
  });

  it('writes ranges and lists of days as the deck does', () => {
    expect(rangeText('2026-09-20', TODAY)).toBe(
      'Sep 20\u2009–\u2009Oct 19, 2026 · 30 days',
    );
    expect(rangeText('2025-12-20', '2026-01-18')).toBe(
      'Dec 20, 2025\u2009–\u2009Jan 18, 2026 · 30 days',
    );
    expect(daysText(['2026-10-08', '2026-10-09'])).toBe('Oct 8\u2009–\u20099');
    expect(daysText(['2026-10-08', '2026-10-10'])).toBe('Oct 8 and Oct 10');
  });
});

describe('periods', () => {
  it('weeks start on Monday; the range cuts the first and last short', () => {
    const weeks = periods('2026-09-20', TODAY, 'WEEK', TODAY);
    expect(weeks.map((week) => [week.key, week.days, week.partial])).toEqual([
      ['2026-09-14', 1, true],
      ['2026-09-21', 7, false],
      ['2026-09-28', 7, false],
      ['2026-10-05', 7, false],
      ['2026-10-12', 7, false],
      ['2026-10-19', 1, true],
    ]);
    expect(periodLabel(weeks[0], 'WEEK')).toBe('Sep 20 (1 day)');
    expect(periodLabel(weeks[1], 'WEEK')).toBe('Sep 21');
  });

  it('days after dataThrough are no data; with no run, every day is', () => {
    const days = periods('2026-10-15', TODAY, 'DAY', '2026-10-17');
    expect(days.map((day) => day.noData)).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(
      periods('2026-10-15', TODAY, 'DAY', null).every((day) => day.noData),
    ).toBe(true);
  });

  it('months are keyed on the 1st and labeled with the year', () => {
    const months = periods('2026-08-15', TODAY, 'MONTH', TODAY);
    expect(months.map((month) => [month.key, month.partial])).toEqual([
      ['2026-08-01', true],
      ['2026-09-01', false],
      ['2026-10-01', true],
    ]);
    expect(periodLabel(months[1], 'MONTH')).toBe('Sep 2026');
  });
});

describe('numbers in words', () => {
  it('durations use two units at most', () => {
    expect([8, 59, 720, 8460, 7200, 97_200, 86_400].map(duration)).toEqual([
      '8 s',
      '59 s',
      '12 min',
      '2 h 21 min',
      '2 h',
      '1 d 3 h',
      '1 d',
    ]);
  });

  it('a rate carries its counts; no rate is a dash', () => {
    expect(rateText({ rate: 0.846, numerator: 170, denominator: 200 })).toBe(
      '85% (170 of 200)',
    );
    expect(rateText({ numerator: 0, denominator: 0 })).toBe('—');
  });

  it('the change against the previous window, in neutral words', () => {
    expect(change('count', 415, 392, 30)).toBe('+6% vs the previous 30 days');
    expect(change('count', 380, 392, 30)).toBe('−3% vs the previous 30 days');
    expect(change('count', 5, 0, 30)).toBeNull();
    expect(change('rate', 0.62, 0.59, 30)).toBe(
      '+3 points vs the previous 30 days',
    );
    expect(change('rate', 0.85, 0.86, 30)).toBe(
      '−1 point vs the previous 30 days',
    );
    expect(change('time', 8460, 9180, 30)).toBe(
      '−12 min vs the previous 30 days',
    );
    expect(change('time', 8, 8.2, 30)).toBe(
      'No change vs the previous 30 days',
    );
    expect(change('rate', null, 0.5, 30)).toBeNull();
  });
});

describe('AI purposes in words', () => {
  it('names every purpose the ledger records, so none shows as its raw value', () => {
    for (const purpose of AI_GENERATION_PURPOSES) {
      expect(PURPOSE_WORDS[purpose]).toEqual(expect.any(String));
    }
    expect(PURPOSE_WORDS.CONFLICT_CHECK).toBe(
      'Conflict checks between documents',
    );
  });
});

describe('analytics words, at their edges', () => {
  const read = (query: string, limit = 400) =>
    readFilters(new URLSearchParams(query), limit, '2026-10-19');

  it('takes only a whole ISO day, before or on the end', () => {
    const fallback = { from: '2026-09-20', to: '2026-10-19' };
    for (const from of ['2026-10-01x', 'x2026-10-01', '2026-02-30']) {
      expect(read(`from=${from}&to=2026-10-05`).filters).toMatchObject(
        fallback,
      );
    }
    expect(read('from=2026-10-06&to=2026-10-05').filters).toMatchObject(
      fallback,
    );
    expect(read('from=2026-10-05&to=2026-10-05')).toEqual({
      filters: {
        department: null,
        by: 'DAY',
        from: '2026-10-05',
        to: '2026-10-05',
      },
      clamped: false,
    });
  });

  it('reads the granularity in any case, and an unknown or empty one as days', () => {
    expect(read('by=week').filters.by).toBe('WEEK');
    expect(read('by=decade').filters.by).toBe('DAY');
    expect(read('by=').filters.by).toBe('DAY');
  });

  it('clamps a range only past the limit, and not at all without one', () => {
    const range = 'from=2026-10-01&to=2026-10-10';
    expect(read(range, 10).clamped).toBe(false);
    expect(read(range, 9)).toEqual({
      filters: {
        department: null,
        by: 'DAY',
        from: '2026-10-02',
        to: '2026-10-10',
      },
      clamped: true,
    });
    expect(read(range, 0)).toMatchObject({
      filters: { from: '2026-10-01', to: '2026-10-10' },
      clamped: false,
    });
  });

  it('says a one-day range in the singular, and lists scattered days with an and', () => {
    expect(rangeText('2026-10-05', '2026-10-05')).toMatch(/ · 1 day$/);
    expect(daysText([])).toBe('');
    expect(daysText(['2026-10-08', '2026-10-10', '2026-10-12'])).toBe(
      'Oct 8, Oct 10 and Oct 12',
    );
  });

  it('turns seconds into minutes at 60, and minutes into hours at 60', () => {
    expect(duration(59)).toBe('59 s');
    expect(duration(60)).toBe('1 min');
    expect(duration(3569)).toBe('59 min');
    expect(duration(3570)).toBe('1 h');
  });

  it('has no change line without both numbers, and says no change when nothing moved', () => {
    expect(change('count', null, 3, 30)).toBeNull();
    expect(change('count', 3, undefined, 30)).toBeNull();
    expect(change('count', 0, 0, 30)).toBe('No change vs the previous 30 days');
    expect(change('count', 5, 0, 30)).toBeNull();
    expect(change('count', 1000, 1001, 30)).toBe(
      'No change vs the previous 30 days',
    );
    expect(change('count', 50, 100, 30)).toBe('−50% vs the previous 30 days');
    expect(change('rate', 0.5, 0.501, 30)).toBe(
      'No change vs the previous 30 days',
    );
    expect(change('rate', 0.51, 0.5, 30)).toBe(
      '+1 point vs the previous 30 days',
    );
  });

  it('marks only a partial week with its days, one day in the singular', () => {
    const period = {
      key: '2026-10-05',
      from: '2026-10-05',
      to: '2026-10-05',
      days: 1,
      partial: true,
      noData: false,
    };
    expect(periodLabel(period, 'WEEK')).toBe('Oct 5 (1 day)');
    expect(periodLabel({ ...period, partial: false }, 'WEEK')).toBe('Oct 5');
    expect(periodLabel(period, 'DAY')).toBe('Oct 5');
  });
});

describe('analytics helpers without rows of their own', () => {
  it('is today on the reader’s calendar, not UTC’s', () => {
    const late = new Date('2026-10-19T23:30:00-05:00');
    jest.spyOn(late, 'getTimezoneOffset').mockReturnValue(300);
    expect(todayIso(late)).toBe('2026-10-19');
    const early = new Date('2026-10-20T00:30:00+09:00');
    jest.spyOn(early, 'getTimezoneOffset').mockReturnValue(-540);
    expect(todayIso(early)).toBe('2026-10-20');
  });

  it('writes a whole day with its year', () => {
    expect(longDay('2026-10-19')).toBe('Oct 19, 2026');
  });

  it('points a change line up, down, flat, or nowhere', () => {
    expect(direction('+6% vs the previous 30 days')).toBe('up');
    expect(direction('−12 min vs the previous 30 days')).toBe('down');
    expect(direction('No change vs the previous 30 days')).toBe('same');
    expect(direction(null)).toBeNull();
    expect(direction('')).toBeNull();
  });

  it('lists every worded key in order, a key with no row as zero', () => {
    expect(
      breakdown({ a: 'Alpha', b: 'Beta' }, [
        { key: 'b', count: 3 },
        { key: 'z', count: 9 },
      ]),
    ).toEqual([
      { key: 'a', label: 'Alpha', count: 0 },
      { key: 'b', label: 'Beta', count: 3 },
    ]);
  });

  it('reads each period’s point, a missing one as asked, and none where there’s no data yet', () => {
    const period = (key: string, noData = false) => ({
      key,
      from: key,
      to: key,
      days: 1,
      partial: false,
      noData,
    });
    const points = [
      { day: '2026-10-01', value: 4 },
      { day: '2026-10-02', value: null },
    ];
    const pick = (point: { value: number | null }) => point.value;

    expect(
      valuesFor(
        [
          period('2026-10-01'),
          period('2026-10-02'),
          period('2026-10-03'),
          period('2026-10-04', true),
        ],
        points,
        pick,
        0,
      ),
    ).toEqual([4, null, 0, null]);
    expect(valuesFor([period('2026-10-03')], points, pick, null)).toEqual([
      null,
    ]);
  });

  it('titles a period by its day, its week or its month', () => {
    const period = {
      key: '2026-10-05',
      from: '2026-10-07',
      to: '2026-10-11',
      days: 5,
      partial: true,
      noData: false,
    };
    expect(periodTitle(period, 'DAY')).toBe('Oct 7, 2026');
    expect(periodTitle(period, 'WEEK')).toBe('Week of Oct 5, 2026');
    expect(periodTitle({ ...period, key: '2026-10-01' }, 'MONTH')).toBe(
      'October 2026',
    );
  });

  it('picks a chart’s time unit from its largest value, each from twice the unit', () => {
    expect(durationUnit(2 * 86_400)).toEqual({ seconds: 86_400, suffix: 'd' });
    expect(durationUnit(2 * 86_400 - 1)).toEqual({
      seconds: 3600,
      suffix: 'h',
    });
    expect(durationUnit(2 * 3600 - 1)).toEqual({ seconds: 60, suffix: 'min' });
    expect(durationUnit(120)).toEqual({ seconds: 60, suffix: 'min' });
    expect(durationUnit(119)).toEqual({ seconds: 1, suffix: 's' });
  });

  it('words a purpose, and one a newer server records as itself', () => {
    expect(purposeWords('DRAFT')).toBe('Reply drafts for agents');
    expect(purposeWords('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });
});
