import { DAY_MS, toIsoDay } from './iso-day.config';

describe('toIsoDay', () => {
  it('**is the UTC calendar day**, whatever this machine’s zone', () => {
    expect(toIsoDay(new Date('2026-12-08T23:30:00Z'))).toBe('2026-12-08');
    expect(toIsoDay(new Date('2026-12-08T23:30:00-05:00'))).toBe('2026-12-09');
  });

  it('a day later is the next day', () => {
    const day = new Date('2026-12-31T00:00:00Z');

    expect(toIsoDay(new Date(day.getTime() + DAY_MS))).toBe('2027-01-01');
    expect(toIsoDay(new Date(day.getTime() + DAY_MS - 1))).toBe('2026-12-31');
  });
});
