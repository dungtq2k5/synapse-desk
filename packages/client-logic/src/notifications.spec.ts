import { dayHeading, newer, notificationHref } from './notifications';

describe('notificationHref', () => {
  it.each([
    ['/tickets/1042', '/tickets/1042?from=notification'],
    ['/settings/billing', '/settings/billing'],
    [null, null],
    ['', null],
    ['tickets/1042', null],
    ['//evil.example/tickets', null],
    ['/\\evil.example', null],
    ['https://evil.example/tickets/1', null],
    ['javascript:alert(1)', null],
  ])('%j → %j', (actionUrl, href) => {
    expect(notificationHref(actionUrl)).toBe(href);
  });
});

describe('dayHeading', () => {
  const now = new Date('2026-10-16T12:00:00Z');
  it.each([
    ['2026-10-16T01:00:00Z', 'Today'],
    ['2026-10-15T23:00:00Z', 'Yesterday'],
    ['2026-10-14T09:00:00Z', '14 Oct'],
  ])('%s → %s', (at, heading) => {
    expect(dayHeading(at, now, 'UTC')).toBe(heading);
  });
});

describe('newer', () => {
  it.each([
    [undefined, 'b', true],
    ['b', undefined, true],
    ['2026-10-24T10:00:00.000001Z', '2026-10-24T10:00:00.000002Z', true],
    ['2026-10-24T10:00:00.000002Z', '2026-10-24T10:00:00.000001Z', false],
    ['2026-10-24T10:00:00.000002Z', '2026-10-24T10:00:00.000002Z', false],
  ])('newer(%s, %s) is %s', (held, incoming, expected) => {
    expect(newer(held, incoming)).toBe(expected);
  });
});
