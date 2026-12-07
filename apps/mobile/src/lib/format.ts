const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * A past moment as the lists show it, in the device's time zone: "Just now",
 * "5 min ago", "2 hr ago", "Yesterday", "3 days ago", "Last week", then
 * "10 Oct".
 *
 * @example relativeTime('2026-10-12T09:00:00Z', new Date('2026-10-12T09:05:00Z')) // '5 min ago'
 */
export function relativeTime(
  at: string | Date,
  now: Date = new Date(),
): string {
  const then = new Date(at);
  const minutes = Math.floor((now.getTime() - then.getTime()) / MINUTE);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;

  const days = Math.round((midnight(now) - midnight(then)) / DAY);
  if (days === 0) return `${Math.floor(minutes / 60)} hr ago`;
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 14) return 'Last week';
  return `${then.getDate()} ${MONTHS[then.getMonth()]}`;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** The local calendar day, as a UTC timestamp, so a DST change counts no hour. */
function midnight(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * A moment's time of day, as a message header shows it, in the device's zone.
 *
 * @example clockTime(new Date(2026, 9, 10, 9, 5)) // '09:05'
 */
export function clockTime(at: string | Date): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * A file's size on an attachment chip.
 *
 * @example fileSize(217_088) // '212 KB'
 * @example fileSize(1_258_291) // '1.2 MB'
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
