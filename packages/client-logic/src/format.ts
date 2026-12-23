import {
  shortDayText,
  zonedParts,
  dateTimeText,
  dateText,
  timeText,
} from '@synapsedesk/contracts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * A past moment as the list and thread show it: "Just now", "5 min ago",
 * "2 hr ago", "Yesterday", "3 days ago", "Last week", then "Oct 10".
 *
 * @example relativeTime('2026-10-12T09:00:00Z', new Date('2026-10-12T09:05:00Z')) // '5 min ago'
 */
export function relativeTime(
  at: string | Date,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const then = new Date(at);
  const minutes = Math.floor((now.getTime() - then.getTime()) / MINUTE);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;

  const days = calendarDays(then, now, timeZone);
  if (days === 0) return `${Math.floor(minutes / 60)} hr ago`;
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'Last week';
  return shortDayText(then, timeZone);
}

/**
 * A moment's calendar day in `timeZone` (the runtime's when absent), as the
 * UTC timestamp of that day's midnight, so two days compare and subtract.
 *
 * @example calendarDay(new Date('2026-10-12T23:30:00Z'), 'Asia/Ho_Chi_Minh') === Date.UTC(2026, 9, 13) // true
 */
export function calendarDay(date: Date, timeZone?: string): number {
  const { year, month, day } = zonedParts(date, timeZone);
  return Date.UTC(year, month - 1, day);
}

/** Whole calendar days between two moments, in the viewer's zone. */
export function calendarDays(from: Date, to: Date, timeZone?: string): number {
  return Math.round(
    (calendarDay(to, timeZone) - calendarDay(from, timeZone)) / DAY,
  );
}

/**
 * A moment in full, as the ticket's details and every tooltip show it.
 *
 * @example absoluteTime('2026-10-10T09:12:00Z', 'UTC') // 'Oct 10, 2026, 9:12 AM'
 */
export function absoluteTime(at: string | Date, timeZone?: string): string {
  return dateTimeText(at, timeZone);
}

/**
 * A day, as every page dates something.
 *
 * @example dayDate('2026-10-02T09:12:00Z', 'UTC') // 'Oct 2, 2026'
 */
export function dayDate(at: string | Date, timeZone?: string): string {
  return dateText(at, timeZone);
}

/**
 * A moment's time of day, as a message header shows it.
 *
 * @example clockTime('2026-10-10T09:12:00Z', 'UTC') // '9:12 AM'
 */
export function clockTime(at: string | Date, timeZone?: string): string {
  return timeText(at, timeZone);
}

/**
 * A moment as the audit log and delivery history write it: "Today, 9:12 AM",
 * "Yesterday, 6:02 PM", then "Oct 15, 9:12 AM".
 *
 * @example logTime('2026-10-12T09:12:00Z', new Date('2026-10-12T10:00:00Z'), 'UTC') // 'Today, 9:12 AM'
 */
export function logTime(
  at: string | Date,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const then = new Date(at);
  const days = calendarDays(then, now, timeZone);
  const day =
    days === 0
      ? 'Today'
      : days === 1
        ? 'Yesterday'
        : shortDayText(then, timeZone);
  return `${day}, ${clockTime(then, timeZone)}`;
}

/**
 * A file's size on an attachment chip.
 *
 * @example fileSize(217_088) // '212 KB'
 * @example fileSize(1_258_291) // '1.2 MB'
 * @example fileSize(5 * 1024 ** 3) // '5 GB'
 */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // Each unit is chosen by the number it would SHOW: a size that rounds to
  // 1024 of one unit reads as 1 of the next, never "1024 KB".
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KB`;
  const mb = (bytes / 1024 ** 2).toFixed(1);
  if (Number(mb) < 1024) return `${mb} MB`;
  return `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;
}

/** A size limit in words, whole megabytes as written. @example limitSize(10 * 1024 ** 2) // '10 MB' */
export function limitSize(bytes: number): string {
  return `${bytes / 1024 ** 2} MB`;
}

/**
 * "{n}/{max}" beside a field with a limit. A screen reader hears it once each
 * time `level` rises: 1 at 90% of the limit, 2 at the limit.
 *
 * @example characterCount(1_800, 2_000) // { text: '1,800/2,000', level: 1 }
 */
export function characterCount(
  length: number,
  max: number,
): { text: string; level: 0 | 1 | 2 } {
  const number = (value: number) => value.toLocaleString('en-US');
  return {
    text: `${number(length)}/${number(max)}`,
    level: length >= max ? 2 : length >= max * 0.9 ? 1 : 0,
  };
}

/**
 * A name's initials, for an avatar with no picture.
 *
 * @example initials('Maya Chen') // 'MC'
 */
export function initials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  const letters =
    parts.length > 1 ? [parts[0], parts[parts.length - 1]] : parts;
  return letters.map((part) => part[0]?.toUpperCase() ?? '').join('');
}

/**
 * A name's first word, for "Write a reply to Priya…".
 *
 * @example firstName('Priya Shah') // 'Priya'
 */
export function firstName(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] ?? fullName;
}

/**
 * Items joined in a sentence.
 *
 * @example andList(['Agent', 'Knowledge manager']) // 'Agent and Knowledge manager'
 * @example andList(['A', 'B', 'C']) // 'A, B and C'
 */
export function andList(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * An ISO calendar date as the date-of-birth field shows it.
 *
 * @example usDate('1990-03-14') // '03/14/1990'
 */
export function usDate(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${month}/${day}/${year}`;
}

/**
 * What is typed into a date-of-birth field, as MM/DD/YYYY: its digits only (at
 * most 8), with a "/" before the 3rd and the 5th digit once that digit is
 * there. A numeric keypad has no "/", and adding a slash only before a digit
 * lets Backspace remove it. A month or day the user ended with a "/" is
 * complete, so a single digit there is padded to two.
 *
 * @example typedDate('031') // '03/1'
 * @example typedDate('03141990') // '03/14/1990'
 * @example typedDate('3/4/1990') // '03/04/1990'
 */
export function typedDate(input: string): string {
  const parts = input.split('/');
  const digits = parts
    .map((part, index) => {
      const kept = part.replaceAll(/\D/g, '');
      const ended = index < 2 && index < parts.length - 1;
      return ended && kept.length === 1 ? `0${kept}` : kept;
    })
    .join('')
    .slice(0, 8);
  return [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)]
    .filter(Boolean)
    .join('/');
}

/**
 * A typed MM/DD/YYYY date as the ISO calendar date the API takes, or null when
 * it isn't a real date in the past.
 *
 * @example isoDate('03/14/1990') // '1990-03-14'
 * @example isoDate('02/30/1990') // null
 */
export function isoDate(
  typed: string,
  today: Date = new Date(),
): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(typed.trim());
  if (!match) return null;
  const [month, day, year] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date > today
  ) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}
