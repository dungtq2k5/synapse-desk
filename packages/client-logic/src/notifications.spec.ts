import { NOTIFICATION_TYPE_VALUES } from '@synapsedesk/contracts';
import {
  dayHeading,
  newer,
  notificationHref,
  priorityLabel,
  typesFor,
  byDay,
} from './notifications';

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
    ['/tickets/1042/edit', '/tickets/1042/edit'],
    ['/tickets/1042?tab=x', '/tickets/1042?tab=x'],
    ['/help/tickets/5', '/help/tickets/5'],
    ['/a//b', '/a//b'],
  ])('%j → %j', (actionUrl, href) => {
    expect(notificationHref(actionUrl)).toBe(href);
  });
});

describe('dayHeading', () => {
  const now = new Date('2026-10-16T12:00:00Z');
  it.each([
    ['2026-10-16T01:00:00Z', 'Today'],
    ['2026-10-15T23:00:00Z', 'Yesterday'],
    ['2026-10-14T09:00:00Z', 'Oct 14'],
  ])('%s → %s', (at, heading) => {
    expect(dayHeading(at, now, 'UTC')).toBe(heading);
  });

  it('says Yesterday late on the 25-hour day the clocks go back', () => {
    // 11:30 PM on Nov 1 in New York; noon on Oct 31 there.
    const late = new Date('2026-11-02T04:30:00Z');

    expect(dayHeading('2026-10-31T16:00:00Z', late, 'America/New_York')).toBe(
      'Yesterday',
    );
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

describe('typesFor', () => {
  it('a person hears about the ticket types only; an administrator about every type, in order', () => {
    const everyone = typesFor(false);
    expect(everyone.length).toBeGreaterThan(0);
    expect(everyone.every((type) => type.startsWith('ticket.'))).toBe(true);
    expect(everyone).toEqual(
      NOTIFICATION_TYPE_VALUES.filter((type) => type.startsWith('ticket.')),
    );
    expect(typesFor(true)).toEqual(NOTIFICATION_TYPE_VALUES);
  });
});

describe('priorityLabel', () => {
  it('names a critical and a high priority, differently, and nothing below', () => {
    const critical = priorityLabel('CRITICAL');
    const high = priorityLabel('HIGH');
    expect(critical).toBeTruthy();
    expect(high).toBeTruthy();
    expect(critical).not.toBe(high);
    expect(priorityLabel('NORMAL')).toBeNull();
    expect(priorityLabel('LOW')).toBeNull();
  });
});

describe('byDay', () => {
  it('groups under day headings, keeping the order they came in', () => {
    // Local times: the headings follow the reader's own calendar.
    const at = (day: number, hour: number) =>
      ({
        id: `${day}-${hour}`,
        createdAt: new Date(2026, 9, day, hour).toISOString(),
      }) as never;
    const items = [at(16, 11), at(16, 9), at(15, 20)];

    expect(byDay(items, new Date(2026, 9, 16, 12))).toEqual([
      ['Today', [items[0], items[1]]],
      ['Yesterday', [items[2]]],
    ]);
  });
});
