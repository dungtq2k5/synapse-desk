import {
  dunningEventId,
  isNotificationType,
  planChangedEventId,
  webhookDisabledEventId,
  NOTIFICATION_TYPE_VALUES,
  NotificationChannel,
  PREFERENCE_CHANNELS,
  PREFERENCE_TYPE_VALUES,
  PREFERENCE_WILDCARD_TYPE,
} from './notification.contract';

describe('the notification contract', () => {
  it('**lists the types in the order a person reads them: by subject, not by code**', () => {
    expect(NOTIFICATION_TYPE_VALUES).toEqual([
      'ticket.assigned',
      'ticket.reassigned',
      'ticket.escalated',
      'ticket.status_changed',
      'ticket.message_created',
      'quota.threshold',
      'limit.threshold',
      'billing.payment_failed',
      'billing.plan_changed',
      'webhook.endpoint_disabled',
    ]);
  });

  it('**PREFERENCE_CHANNELS never contains WEBHOOK**', () => {
    // The omission used to be guarded by nothing — no comment on the list, no
    // test — and the two comments that existed both said "unimplemented",
    // which the implementation made false. The durable reason: a webhook
    // endpoint belongs to the ORGANIZATION, so a per-user preference over it
    // would either do nothing or silently break the whole tenant's
    // integration. Whoever turns this red is choosing to build that setting,
    // and should have to argue with this sentence to do it.
    expect(PREFERENCE_CHANNELS).not.toContain(NotificationChannel.WEBHOOK);

    // The control: the list is the other four, so an emptied list cannot pass
    // the assertion above by accident.
    expect([...PREFERENCE_CHANNELS].sort()).toEqual(
      [
        NotificationChannel.IN_APP,
        NotificationChannel.EMAIL,
        NotificationChannel.SMS,
        NotificationChannel.PUSH,
      ].sort(),
    );
  });

  it('every notification type is a dotted subject-style string', () => {
    // The vocabulary is also the WEBHOOK payload's public `type` field, so a
    // member that drifted from the `noun.verb` shape would land in customer
    // parsers. Loose on depth, strict on charset.
    for (const type of NOTIFICATION_TYPE_VALUES) {
      expect(type).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
    }
    expect(NOTIFICATION_TYPE_VALUES.length).toBeGreaterThanOrEqual(10);
  });
});

describe('stored notification and preference types', () => {
  it('knows every type this build sends, and not a retired or misspelled one', () => {
    for (const type of NOTIFICATION_TYPE_VALUES) {
      expect(isNotificationType(type)).toBe(true);
    }
    expect(isNotificationType('ticket.teleported')).toBe(false);
    expect(isNotificationType(undefined)).toBe(false);
  });

  it('offers a preference for every type, after the catch-all that covers them all', () => {
    expect(PREFERENCE_TYPE_VALUES).toEqual([
      PREFERENCE_WILDCARD_TYPE,
      ...NOTIFICATION_TYPE_VALUES,
    ]);
  });
});

describe('event ids', () => {
  it('**name what happened, so a repeat of it is told once**', () => {
    expect(dunningEventId('evt_1')).toBe('dunning:evt_1');
    expect(planChangedEventId('org-1', 'c1')).toBe('plan-changed:org-1:c1');
    expect(webhookDisabledEventId('e1', 'd1')).toBe('webhook-disabled:e1:d1');
  });
});
