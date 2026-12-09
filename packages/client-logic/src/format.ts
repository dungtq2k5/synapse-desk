const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * A past moment as the list and thread show it: "Just now", "5 min ago",
 * "2 hr ago", "Yesterday", "3 days ago", "Last week", then "10 Oct".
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
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(then);
}

/**
 * A moment's calendar day in `timeZone` (the runtime's when absent), as the
 * UTC timestamp of that day's midnight, so two days compare and subtract.
 * Read from `formatToParts`, which names each part, never from a locale's
 * pattern.
 *
 * @example calendarDay(new Date('2026-10-12T23:30:00Z'), 'Asia/Ho_Chi_Minh') === Date.UTC(2026, 9, 13) // true
 */
export function calendarDay(date: Date, timeZone?: string): number {
  const part: Record<string, number> = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', {
    timeZone,
  }).formatToParts(date)) {
    part[type] = Number(value);
  }
  return Date.UTC(part.year, part.month - 1, part.day);
}

/** Whole calendar days between two moments, in the viewer's zone. */
function calendarDays(from: Date, to: Date, timeZone?: string): number {
  return Math.round(
    (calendarDay(to, timeZone) - calendarDay(from, timeZone)) / DAY,
  );
}

/**
 * A moment in full, as the ticket's details and every tooltip show it.
 *
 * @example absoluteTime('2026-10-10T09:12:00Z', 'UTC') // '10 Oct 2026, 09:12'
 */
export function absoluteTime(at: string | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(new Date(at));
}

/**
 * A day, as the knowledge pages date an article.
 *
 * @example dayDate('2026-10-02T09:12:00Z', 'UTC') // '2 Oct 2026'
 */
export function dayDate(at: string | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(new Date(at));
}

/**
 * A moment's time of day, as a message header shows it.
 *
 * @example clockTime('2026-10-10T09:12:00Z', 'UTC') // '09:12'
 */
export function clockTime(at: string | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  }).format(new Date(at));
}

/**
 * A moment as the audit log and delivery history write it: "Today, 09:12",
 * "Yesterday, 18:02", then "15 Oct, 09:12".
 *
 * @example logTime('2026-10-12T09:12:00Z', new Date('2026-10-12T10:00:00Z'), 'UTC') // 'Today, 09:12'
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
        : new Intl.DateTimeFormat('en-GB', {
            day: 'numeric',
            month: 'short',
            timeZone,
          }).format(then);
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
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Number((bytes / 1024 ** 3).toFixed(1))} GB`;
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
 * A date as the account screens write one.
 *
 * @example calendarDate('2026-10-20T12:00:00Z') // 'Oct 20, 2026'
 */
export function calendarDate(at: string | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone,
  }).format(new Date(at));
}

/**
 * A date with its time, as the account screens write one.
 *
 * @example calendarTime('2026-10-13T09:12:00Z', 'UTC') // 'Oct 13, 2026, 9:12 AM'
 */
export function calendarTime(at: string | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  }).format(new Date(at));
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
