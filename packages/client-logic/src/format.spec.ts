import {
  absoluteTime,
  andList,
  calendarDay,
  clockTime,
  fileSize,
  firstName,
  initials,
  isoDate,
  logTime,
  relativeTime,
  typedDate,
  usDate,
  characterCount,
  limitSize,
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

describe('format at its boundaries', () => {
  const now = new Date('2026-10-12T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

  it.each([
    [ago(60_000), '1 min ago'],
    [ago(60 * 60_000), '1 hr ago'],
    ['2026-10-05T12:00:00Z', 'Last week'],
    ['2026-09-28T12:00:00Z', 'Sep 28'],
  ])('relativeTime(%s) is %s', (at, expected) => {
    expect(relativeTime(at, now, 'UTC')).toBe(expected);
  });

  it.each([
    [1023, '1023 B'],
    [1024, '1 KB'],
    [1024 * 1024, '1.0 MB'],
    [1024 ** 3, '1 GB'],
    // A size that would round to 1024 of a unit reads as 1 of the next.
    [1_048_063, '1023 KB'],
    [1_048_064, '1.0 MB'],
    [1_048_575, '1.0 MB'],
    [1_048_576, '1.0 MB'],
    [1_073_689_395, '1023.9 MB'],
    [1_073_689_396, '1 GB'],
    [1_073_741_823, '1 GB'],
  ])('fileSize(%d) is %s', (bytes, expected) => {
    expect(fileSize(bytes)).toBe(expected);
  });

  it('takes the first name after leading spaces', () => {
    expect(firstName('  Priya Shah')).toBe('Priya');
  });
});

describe('logTime', () => {
  const now = new Date('2026-10-16T12:00:00Z');
  it.each([
    ['2026-10-16T09:12:00Z', 'Today, 9:12 AM'],
    ['2026-10-15T18:02:00Z', 'Yesterday, 6:02 PM'],
    ['2026-10-14T09:12:00Z', 'Oct 14, 9:12 AM'],
  ])('%s is %s', (at, expected) => {
    expect(logTime(at, now, 'UTC')).toBe(expected);
  });
});

describe('andList', () => {
  it.each([
    [[], ''],
    [['Agent'], 'Agent'],
    [['Agent', 'Knowledge manager'], 'Agent and Knowledge manager'],
    [['A', 'B', 'C'], 'A, B and C'],
  ])('%j is %j', (items, expected) => {
    expect(andList(items)).toBe(expected);
  });
});

describe('dates of birth', () => {
  const today = new Date('2026-12-10T12:00:00Z');

  it('shows an ISO date as MM/DD/YYYY', () => {
    expect(usDate('1990-03-14')).toBe('03/14/1990');
  });

  it('reads a typed date, trimmed, as the ISO date the API takes', () => {
    expect(isoDate(' 3/4/1990 ', today)).toBe('1990-03-04');
    expect(isoDate('12/10/2026', today)).toBe('2026-12-10');
  });

  it.each([
    '02/30/1990',
    '13/01/1990',
    '00/10/1990',
    '03/14/199',
    'a3/14/1990',
    '03/14/1990x',
    '12/11/2026',
    // A year below 100: Date.UTC would read it as 19xx.
    '01/01/0050',
  ])('refuses %j', (typed) => {
    expect(isoDate(typed, today)).toBeNull();
  });
});

describe('typedDate', () => {
  it.each([
    ['', ''],
    ['0', '0'],
    ['03', '03'],
    ['031', '03/1'],
    ['0314', '03/14'],
    ['03141', '03/14/1'],
    ['03141990', '03/14/1990'],
    // A pasted date with its slashes comes out unchanged.
    ['03/14/1990', '03/14/1990'],
    // Backspace over a slash leaves no trailing slash.
    ['03/', '03'],
    ['03/14/', '03/14'],
    // More than 8 digits: the rest is dropped.
    ['031419901', '03/14/1990'],
    // Letters and other characters are dropped.
    ['0a3-14 x1990', '03/14/1990'],
    // A month or day ended with a "/" is complete: one digit is padded.
    ['3/4/1990', '03/04/1990'],
    ['3/', '03'],
    ['12/5/', '12/05'],
    ['03/', '03'],
    // Only a month and a day are padded, never the year.
    ['03/14/1/', '03/14/1'],
  ])('%j is shown as %j', (input, expected) => {
    expect(typedDate(input)).toBe(expected);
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

describe('characterCount', () => {
  it.each([
    [0, 0],
    [1_799, 0],
    [1_800, 1],
    [1_999, 1],
    [2_000, 2],
    [2_001, 2],
  ])('%i of 2,000 is level %i', (length, level) => {
    expect(characterCount(length, 2_000).level).toBe(level);
  });

  it('writes both numbers with separators', () => {
    expect(characterCount(1_800, 2_000).text).toBe('1,800/2,000');
  });
});

it('limitSize writes whole megabytes', () => {
  expect(limitSize(100 * 1024 ** 2)).toBe('100 MB');
});
