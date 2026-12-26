import { zonedParts } from '@synapsedesk/contracts';
import {
  backfillWindow,
  safeTimezone,
  trailingWindow,
  wholeLocalDays,
} from './rollup-window';

const DAY = 24 * 60 * 60 * 1000;

describe('safeTimezone', () => {
  it('keeps a zone Postgres reads as Intl does', () => {
    for (const zone of [
      'Asia/Ho_Chi_Minh',
      'America/New_York',
      'asia/ho_chi_minh',
      'US/Pacific',
      'GMT',
      // POSIX sign, the IANA name's own: UTC-7 to both.
      'Etc/GMT+7',
    ]) {
      expect(safeTimezone(zone)).toBe(zone);
    }
  });

  it('falls back to UTC for a bare offset, which Postgres reads reversed', () => {
    // Intl reads `+07:00` as UTC+7, Postgres's AT TIME ZONE as UTC-7, and
    // Postgres refuses `+0700` outright, aborting every tenant's rollup.
    for (const zone of ['+07:00', '-05:00', '+0700']) {
      expect(safeTimezone(zone)).toBe('UTC');
    }
  });

  it('falls back to UTC for no zone, or one nothing knows', () => {
    for (const zone of [
      null,
      undefined,
      '',
      'Mars/Base',
      ' Asia/Ho_Chi_Minh ',
    ]) {
      expect(safeTimezone(zone)).toBe('UTC');
    }
  });
});

describe('trailingWindow', () => {
  it('ends now and reaches one day further back than asked, leaving its input alone', () => {
    const now = new Date('2026-10-12T02:00:00Z');
    const window = trailingWindow(now, 3);

    expect(window).toEqual({
      since: new Date('2026-10-08T02:00:00Z'),
      until: now,
    });
    expect(window.until).not.toBe(now);
    expect(now.toISOString()).toBe('2026-10-12T02:00:00.000Z');
  });

  it('counts whole UTC days across a daylight-saving change', () => {
    // New York springs forward on 2026-03-08; the window is instants, so
    // it still spans exactly days + 1 of 24 hours.
    const now = new Date('2026-03-09T02:00:00Z');
    const { since, until } = trailingWindow(now, 2);

    expect(until.getTime() - since.getTime()).toBe(3 * DAY);
  });
});

describe('backfillWindow', () => {
  it('covers both named days whole, with a day of margin each side', () => {
    expect(
      backfillWindow(
        new Date('2026-03-01T15:45:00Z'),
        new Date('2026-03-31T08:00:00Z'),
      ),
    ).toEqual({
      since: new Date('2026-02-28T00:00:00Z'),
      until: new Date('2026-04-02T00:00:00Z'),
    });
  });

  it('leaves the days it was given alone', () => {
    const from = new Date('2026-03-01T15:45:00Z');
    const to = new Date('2026-03-31T08:00:00Z');
    backfillWindow(from, to);

    expect([from.toISOString(), to.toISOString()]).toEqual([
      '2026-03-01T15:45:00.000Z',
      '2026-03-31T08:00:00.000Z',
    ]);
  });
});

describe('wholeLocalDays', () => {
  /** An instant's local date, as Postgres's `::date` in that zone reads it. */
  const dateIn = (zone: string) => (instant: Date | number) => {
    const { year, month, day } = zonedParts(instant, zone);
    return Date.UTC(year, month - 1, day);
  };
  const NIGHTLY = trailingWindow(new Date('2026-03-10T02:00:00Z'), 3);
  const MARCH_1_TO_2 = backfillWindow(
    new Date('2026-03-01T00:00:00Z'),
    new Date('2026-03-02T00:00:00Z'),
  );
  const around = (day: string) => ({
    since: new Date(`${day}T03:30:00Z`),
    until: new Date(+new Date(`${day}T03:30:00Z`) + 2 * DAY),
  });

  it.each([
    ['the nightly run, UTC', 'UTC', NIGHTLY],
    ['the nightly run, UTC+7', 'Asia/Ho_Chi_Minh', NIGHTLY],
    ['the nightly run, UTC-5', 'America/Bogota', NIGHTLY],
    ['the nightly run, UTC-8', 'America/Los_Angeles', NIGHTLY],
    ['a backfill, UTC', 'UTC', MARCH_1_TO_2],
    ['a backfill, UTC+7', 'Asia/Ho_Chi_Minh', MARCH_1_TO_2],
    ['a backfill, UTC-5', 'America/Bogota', MARCH_1_TO_2],
    ['a backfill, UTC-8', 'America/Los_Angeles', MARCH_1_TO_2],
    ['a 23-hour day', 'America/Los_Angeles', around('2026-03-08')],
    ['a 25-hour day', 'America/Los_Angeles', around('2026-11-01')],
    ['a day with no midnight', 'America/Havana', around('2026-03-08')],
    ['a day with two midnights', 'America/Havana', around('2026-11-01')],
    ['the farthest zone ahead', 'Pacific/Kiritimati', NIGHTLY],
    ['the farthest zone behind', 'Etc/GMT+12', NIGHTLY],
    ['a half-hour zone', 'Asia/Kolkata', NIGHTLY],
  ])('**the days deleted are the days counted: %s**', (_name, zone, window) => {
    const days = wholeLocalDays(window, zone);
    const dateOf = dateIn(zone);
    const [first, end] = [dateOf(days.since), dateOf(days.until)];

    // Never narrower than asked.
    expect(+days.since).toBeLessThanOrEqual(+window.since);
    expect(+days.until).toBeGreaterThanOrEqual(+window.until);

    const wrong: string[] = [];
    for (
      let instant = +window.since - 3 * DAY;
      instant < +window.until + 3 * DAY;
      instant += 15 * 60 * 1000
    ) {
      const date = dateOf(instant);
      const deleted = date >= first && date < end;
      const counted = instant >= +days.since && instant < +days.until;
      if (deleted !== counted) wrong.push(new Date(instant).toISOString());
    }
    expect(wrong).toEqual([]);
  });

  it('leaves a window already on local midnights as it is', () => {
    const window = {
      since: new Date('2026-03-05T17:00:00Z'),
      until: new Date('2026-03-06T17:00:00Z'),
    };

    expect(wholeLocalDays(window, 'Asia/Ho_Chi_Minh')).toEqual(window);
  });
});
