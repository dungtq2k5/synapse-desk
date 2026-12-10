import {
  absoluteTime,
  calendarDay,
  clockTime,
  fileSize,
  firstName,
  initials,
  relativeTime,
} from './format';

describe('format', () => {
  const now = new Date('2026-10-12T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

  it.each([
    [ago(20_000), 'Just now'],
    [ago(5 * 60_000), '5 min ago'],
    [ago(3 * 3_600_000), '3 hr ago'],
    ['2026-10-11T20:00:00Z', 'Yesterday'],
    ['2026-10-09T08:00:00Z', '3 days ago'],
    ['2026-10-03T08:00:00Z', 'Last week'],
    ['2026-09-20T08:00:00Z', 'Sep 20'],
  ])('relativeTime(%s) is %s', (at, expected) => {
    expect(relativeTime(at, now, 'UTC')).toBe(expected);
  });

  it('formats absolute times, clock times, sizes and names', () => {
    expect(absoluteTime('2026-10-10T09:12:00Z', 'UTC')).toBe(
      'Oct 10, 2026, 9:12 AM',
    );
    expect(clockTime('2026-10-10T09:12:00Z', 'UTC')).toBe('9:12 AM');
    expect(fileSize(217_088)).toBe('212 KB');
    expect(fileSize(5 * 1024 ** 3)).toBe('5 GB');
    expect(fileSize(4.2 * 1024 ** 3)).toBe('4.2 GB');
    expect(fileSize(1_258_291)).toBe('1.2 MB');
    expect(fileSize(900)).toBe('900 B');
    expect(initials('Maya Chen')).toBe('MC');
    expect(initials('Priya Anand Shah')).toBe('PS');
    expect(initials('Cher')).toBe('C');
    expect(firstName('Priya Shah')).toBe('Priya');
  });
});

describe('calendarDay', () => {
  it('is the day in the given zone, not the runtime’s', () => {
    // 23:30 UTC on the 12th is already the 13th in Ho Chi Minh City (UTC+7).
    const late = new Date('2026-10-12T23:30:00Z');
    expect(calendarDay(late, 'UTC')).toBe(Date.UTC(2026, 9, 12));
    expect(calendarDay(late, 'Asia/Ho_Chi_Minh')).toBe(Date.UTC(2026, 9, 13));
  });
});
