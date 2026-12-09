import type { NotificationResponseDto } from '@synapsedesk/api-client';
import type { NotificationType } from '@synapsedesk/contracts';
import { calendarDay } from './format';

/** The groups the screens sort notification types into, in their order. */
export const NOTIFICATION_GROUPS = [
  'Tickets',
  'Usage and billing',
  'Integrations',
] as const;
export type NotificationGroup = (typeof NOTIFICATION_GROUPS)[number];

/** Each type as the screens show it: label, group and description. */
export const NOTIFICATION_TYPE_DISPLAY: Record<
  NotificationType,
  {
    label: string;
    group: NotificationGroup;
    description: string;
  }
> = {
  'ticket.assigned': {
    label: 'Assigned to you',
    group: 'Tickets',
    description: 'A ticket is assigned to you.',
  },
  'ticket.reassigned': {
    label: 'Reassigned',
    group: 'Tickets',
    description: 'A ticket of yours moves to someone else.',
  },
  'ticket.escalated': {
    label: 'Escalated',
    group: 'Tickets',
    description: 'A ticket you handle is escalated.',
  },
  'ticket.status_changed': {
    label: 'Status changed',
    group: 'Tickets',
    description: 'A ticket you handle or raised changes status.',
  },
  'ticket.message_created': {
    label: 'New messages',
    group: 'Tickets',
    description: 'Someone replies on a ticket you follow.',
  },
  'quota.threshold': {
    label: 'AI allowance',
    group: 'Usage and billing',
    description: 'The organization’s AI allowance reaches 80%, 95% or 100%.',
  },
  'limit.threshold': {
    label: 'Plan limits',
    group: 'Usage and billing',
    description:
      'Agent seats, storage or documents reach 80%, 95% or 100% of the plan.',
  },
  'billing.payment_failed': {
    label: 'Payment failed',
    group: 'Usage and billing',
    description: 'A payment for the plan fails.',
  },
  'billing.plan_changed': {
    label: 'Plan changed',
    group: 'Usage and billing',
    description: 'The organization’s plan changes.',
  },
  'webhook.endpoint_disabled': {
    label: 'Webhook turned off',
    group: 'Integrations',
    description: 'A webhook endpoint is turned off after repeated failures.',
  },
};

/** The types a person may hear about: the administrator's groups need `organization.update`. */
export function typesFor(administrator: boolean): NotificationType[] {
  return (Object.keys(NOTIFICATION_TYPE_DISPLAY) as NotificationType[]).filter(
    (type) =>
      administrator || NOTIFICATION_TYPE_DISPLAY[type].group === 'Tickets',
  );
}

/** The words a priority adds; none for `NORMAL` and `LOW`. */
export function priorityLabel(
  priority: NotificationResponseDto['priority'],
): string | null {
  if (priority === 'CRITICAL') return 'Critical';
  if (priority === 'HIGH') return 'High priority';
  return null;
}

/**
 * Where opening a notification goes: its `actionUrl` when that's a path on
 * this origin, else nowhere (`null`), so a stored value can never send a
 * person off-site. A ticket link carries `?from=notification`, so its
 * not-found page leads back here.
 *
 * @example notificationHref('/tickets/1042') // '/tickets/1042?from=notification'
 * @example notificationHref('//evil.example') // null
 * @example notificationHref('https://evil.example') // null
 */
export function notificationHref(actionUrl: string | null): string | null {
  if (!actionUrl?.startsWith('/') || /^\/[/\\]/.test(actionUrl)) return null;
  return /^\/tickets\/[^/?#]+$/.test(actionUrl)
    ? `${actionUrl}?from=notification`
    : actionUrl;
}

/**
 * The day heading a notification sits under: "Today", "Yesterday", then
 * "14 Oct".
 *
 * @example dayHeading('2026-10-16T08:00:00Z', new Date('2026-10-16T12:00:00Z'), 'UTC') // 'Today'
 */
export function dayHeading(
  at: string,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const day = calendarDay(new Date(at), timeZone);
  if (day === calendarDay(now, timeZone)) return 'Today';
  if (day === calendarDay(yesterday, timeZone)) return 'Yesterday';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone,
  }).format(new Date(at));
}

/**
 * Whether an incoming unread count should replace the one held: the count
 * arrives three ways (a refetch, a write's answer, a push), in any order, so
 * the newest by when the server counted it wins. Equal means the same moment,
 * so the held one stays. A count without `countedAt` (an older server) is
 * applied.
 *
 * @example newer('2026-10-24T10:00:00.000002Z', '2026-10-24T10:00:00.000001Z') // false
 */
export function newer(
  held: string | null | undefined,
  incoming: string | null | undefined,
): boolean {
  if (!incoming || !held) return true;
  // One fixed-width UTC form, so text order is time order.
  return incoming > held;
}
