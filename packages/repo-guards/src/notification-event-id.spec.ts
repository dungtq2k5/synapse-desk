import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  dunningEventId,
  limitThresholdEventId,
  NOTIFICATION_TYPES,
  type NotificationEventId,
  type NotificationEventSource,
  planChangedEventId,
  quotaThresholdEventId,
  webhookDisabledEventId,
} from '@synapsedesk/contracts';

/**
 * Every id a producer gives a notification fits the columns that keep it.
 *
 * `webhook_deliveries.event_id` was a UUID while no producer wrote one: every
 * insert failed under a catch that logged it, and no event was ever sent. The
 * type refuses a UUID where an id is made; this holds the columns to the ids.
 */
describe('a notification’s event id', () => {
  const UUID = '00000000-0000-4000-8000-000000000000';
  const STRIPE_EVENT = 'evt_1Q2w3E4r5T6y7U8i9O0pAsDf';

  // A source added to the type fails to compile here until it has its longest.
  const LONGEST: Record<NotificationEventSource, NotificationEventId> = {
    [NOTIFICATION_TYPES.ticketAssigned]: `ticket.assigned:${UUID}:${UUID}`,
    [NOTIFICATION_TYPES.ticketReassigned]: `ticket.reassigned:${UUID}:${UUID}`,
    [NOTIFICATION_TYPES.ticketEscalated]: `ticket.escalated:${UUID}:${new Date(0).toISOString()}`,
    [NOTIFICATION_TYPES.ticketMessageCreated]: `ticket.message_created:${UUID}`,
    [NOTIFICATION_TYPES.ticketStatusChanged]: `ticket.status_changed:${UUID}:PENDING_AGENT`,
    quota: quotaThresholdEventId(UUID, new Date('2100-01-01'), 100),
    limit: limitThresholdEventId(UUID, 'documents', 100, 1_000_000),
    dunning: dunningEventId(STRIPE_EVENT),
    'plan-changed': planChangedEventId(UUID, UUID),
    'webhook-disabled': webhookDisabledEventId(UUID, UUID),
  };

  const columns = [
    ...readFileSync(
      join(
        __dirname,
        '../../../services/notification-service/prisma/schema.prisma',
      ),
      'utf8',
    ).matchAll(/@map\("event_id"\)\s+@db\.(\S+)/g),
  ].map(([, type]) => type);

  it('is kept in two columns, a notification’s and a webhook delivery’s', () => {
    expect(columns).toHaveLength(2);
  });

  it.each(Object.entries(LONGEST))('**%s fits both**', (_source, id) => {
    for (const type of columns) {
      const length = Number(/^VarChar\((\d+)\)$/.exec(type)?.[1]);
      expect(id.length).toBeLessThanOrEqual(length);
    }
  });
});
