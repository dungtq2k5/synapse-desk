import { clockTime, fileSize, relativeTime } from './format';

describe('relativeTime', () => {
  const now = new Date(2026, 9, 12, 12, 0);
  it.each([
    [new Date(2026, 9, 12, 11, 59, 30), 'Just now'],
    [new Date(2026, 9, 12, 11, 55), '5 min ago'],
    [new Date(2026, 9, 12, 9, 0), '3 hr ago'],
    [new Date(2026, 9, 11, 23, 0), 'Yesterday'],
    [new Date(2026, 9, 9, 12, 0), '3 days ago'],
    [new Date(2026, 9, 3, 12, 0), 'Last week'],
    [new Date(2026, 8, 14, 12, 0), '14 Sep'],
  ])('%s reads %s', (at, text) => {
    expect(relativeTime(at, now)).toBe(text);
  });
});

it('clockTime is the local time of day, 24-hour', () => {
  expect(clockTime(new Date(2026, 9, 10, 9, 5))).toBe('09:05');
});

it('fileSize reads like the web', () => {
  expect(fileSize(217_088)).toBe('212 KB');
  expect(fileSize(1_258_291)).toBe('1.2 MB');
});
