import { toIsoDay } from './iso-day';

describe('toIsoDay', () => {
  it('is the UTC calendar day, whatever the hour', () => {
    expect(toIsoDay(new Date('2026-12-08T23:30:00Z'))).toBe('2026-12-08');
    expect(toIsoDay(new Date('2026-12-08T00:00:00Z'))).toBe('2026-12-08');
  });
});
