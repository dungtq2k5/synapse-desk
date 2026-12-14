import { backfillWindow, safeTimezone, trailingWindow } from './rollup-window';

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
