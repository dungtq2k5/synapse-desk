import {
  DAY_MS,
  ROLLUP_TRAILING_DAYS,
  toIsoDay,
  zonedParts,
} from '@synapsedesk/contracts';
import { trailingWindow, wholeLocalDays } from '@synapsedesk/core';
import { AnalyticsCacheService } from './analytics-cache.service';

describe('how long an analytics answer is kept', () => {
  const cache = new AnalyticsCacheService({} as never);
  const DAY_SECONDS = 24 * 60 * 60;

  /** The oldest local day a run at `now` rewrites in `zone`. */
  const oldestRewritten = (now: Date, zone: string) => {
    const window = trailingWindow(now, ROLLUP_TRAILING_DAYS);
    const { year, month, day } = zonedParts(
      wholeLocalDays(window, zone).since,
      zone,
    );
    return toIsoDay(new Date(Date.UTC(year, month - 1, day)));
  };

  it.each(['UTC', 'Pacific/Kiritimati', 'Etc/GMT+12', 'America/Los_Angeles'])(
    '**no day a run may still rewrite is kept for a day: %s**',
    (zone) => {
      for (let hour = 0; hour < 24; hour++) {
        const now = new Date(Date.UTC(2026, 11, 25, hour, 30));

        expect(cache.ttlSecondsFor(oldestRewritten(now, zone), now)).toBe(60);
      }
    },
  );

  it('a range ending before them is', () => {
    const now = new Date('2026-12-25T02:00:00Z');
    const oldest = oldestRewritten(now, 'Etc/GMT+12');
    const before = toIsoDay(new Date(+new Date(oldest) - DAY_MS));

    expect(cache.ttlSecondsFor(before, now)).toBe(DAY_SECONDS);
    expect(cache.ttlSecondsFor('2026-01-31', now)).toBe(DAY_SECONDS);
    expect(cache.ttlSecondsFor('2026-12-25', now)).toBe(60);
  });
});
