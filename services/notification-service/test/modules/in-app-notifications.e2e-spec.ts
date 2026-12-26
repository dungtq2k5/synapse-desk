import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DeliverySkipReason,
  DeliveryStatus,
  DigestMode,
  EmailTemplateName,
  NOTIFICATION_REALTIME_PATTERNS,
  NOTIFICATION_TYPES,
  NotificationChannel,
  NotificationPriority,
  NotificationResourceType,
  quotaThresholdEventId,
  limitThresholdEventId,
  type PermissionCode,
  type AlertThreshold,
  dunningEventId,
  planChangedEventId,
} from '@synapsedesk/contracts';
import { compareAlphabetically } from '@synapsedesk/core';
import { of, throwError } from 'rxjs';
import { UnprocessableMessage } from '@synapsedesk/nest-common';
import {
  missingObjects,
  seederObjectNames,
} from '@synapsedesk/testing/schema-objects';
import { bootstrapE2eTest, E2eFixture } from '../utils/bootstrap';
import { failNextCreate } from '../utils/scoped-fault';
import { InAppNotificationService } from '../../src/modules/in-app/in-app-notification.service';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { EmailService } from '../../src/modules/email/email.service';
import { NotificationsController } from '../../src/modules/notifications.controller';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';

/**
 * Domain E's write path.
 *
 * **Every assertion here is on something a user could SEE**: a row in their
 * feed, a captured outbound email, or a delivery record that answers *"why
 * didn't I get one?"*. That is the point of the finding this suite was born
 * from — the emit was never the failure. `quota-alert.service.ts` published
 * correctly, idempotently, to the right audience, into a subject with no
 * subscriber, and a test asserting the emit is exactly what let it reach
 * production looking finished.
 */
describe('In-app notification delivery (e2e)', () => {
  let fx: E2eFixture;
  let inApp: InAppNotificationService;

  let listPermissionHolders: jest.SpyInstance;
  let listUsersByIds: jest.SpyInstance;
  let sendEmail: jest.SpyInstance;

  const ORG = '11111111-1111-4111-8111-111111111111';

  /** The permission `quota-alert.service.ts` addresses its alerts to. */
  const AUDIENCE: PermissionCode = 'organization.update';
  const CYCLE_START = new Date('2026-08-01T00:00:00.000Z');

  const ADMINS = [
    {
      userId: '22222222-2222-4222-8222-222222222222',
      email: 'admin@tenant.test',
      fullName: 'Ada Admin',
      quietHoursStart: null,
      quietHoursEnd: null,
      timezone: null,
    },
    {
      userId: '33333333-3333-4333-8333-333333333333',
      email: 'owner@tenant.test',
      fullName: 'Owen Owner',
      quietHoursStart: null,
      quietHoursEnd: null,
      timezone: null,
    },
  ];

  /** A seat/storage/document level alert — `LimitAlertPublisher`'s command. */
  const limitAlert = (threshold: AlertThreshold) => ({
    ...quotaAlert(threshold),
    type: NOTIFICATION_TYPES.limitThreshold,
    eventId: limitThresholdEventId(ORG, 'seats', threshold, 0),
    title: `Seats ${threshold}% used`,
    body: 'Inviting another teammate will be refused at 100%.',
    data: { dimension: 'seats' as const, threshold },
  });

  /** `DunningService`'s command — always CRITICAL, retry date in `data`. */
  const paymentFailed = ({ nextAttempt }: { nextAttempt: string | null }) => ({
    ...quotaAlert(100),
    type: NOTIFICATION_TYPES.paymentFailed,
    eventId: dunningEventId(`evt_${nextAttempt ?? 'final'}`),
    title: 'A payment did not go through',
    body: 'We could not take payment for your subscription.',
    data: {
      nextAttempt,
      amountDue: 4_900,
      currency: 'usd',
      attemptCount: 1,
    },
  });

  /**
   * A type with no email template.
   *
   * **CRITICAL here, NORMAL in production** — deliberately. The producer
   * publishes plan-changed at `NORMAL`, so the priority gate returns before the
   * email arm and the switch is never consulted. That gate is a second guard,
   * and testing through it would mean this test passes for a reason that has
   * nothing to do with the arm it names. Forced past it, what is left is the
   * property: a type the switch answers `null` for sends no email.
   */
  const planChanged = () => ({
    ...quotaAlert(80),
    type: NOTIFICATION_TYPES.planChanged,
    eventId: planChangedEventId(ORG, 'evt_1'),
    title: 'Your plan was updated',
    body: 'The limits on your workspace have changed.',
    data: undefined,
    priority: NotificationPriority.CRITICAL,
  });

  /** The command `quota-alert.service.ts` actually emits. */
  const quotaAlert = (threshold: AlertThreshold, overrides = {}) => {
    return {
      organizationId: ORG,
      // The ORIGINATING event, never the transport subject.
      type: NOTIFICATION_TYPES.quotaThreshold,
      audience: { kind: 'permission' as const, permission: AUDIENCE },
      // DERIVED, never generated — the property the UNIQUE index relies on.
      eventId: quotaThresholdEventId(ORG, CYCLE_START, threshold),
      title: `AI budget ${threshold}% used`,
      body: 'At 100%, all self-service questions will route to your agents.',
      data: { threshold },
      priority:
        threshold >= 100
          ? NotificationPriority.CRITICAL
          : NotificationPriority.NORMAL,
      occurredAt: new Date().toISOString(),
      resourceType: NotificationResourceType.ORGANIZATION,
      resourceId: ORG,
      ...overrides,
    };
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    inApp = fx.moduleRef.get(InAppNotificationService);

    // auth-service is not running for this suite, and the AUDIENCE is the one
    // variable every test here wants to control.
    const authReference = fx.moduleRef.get(AuthReferenceService);
    listPermissionHolders = jest.spyOn(authReference, 'listPermissionHolders');
    listUsersByIds = jest.spyOn(authReference, 'listUsersByIds');

    // The email provider is never reached. Asserting on the CAPTURED command
    // proves what a recipient would receive without making the test depend on
    // a mail server.
    sendEmail = jest.spyOn(fx.moduleRef.get(EmailService), 'send');
  });

  beforeEach(async () => {
    await fx.reset();
    jest.clearAllMocks();

    listPermissionHolders.mockResolvedValue(ADMINS);
    listUsersByIds.mockResolvedValue(ADMINS);
    sendEmail.mockResolvedValue({ messageId: '<sent-1@synapsedesk>' });
  });

  afterAll(async () => {
    await fx.close();
  });

  describe('a threshold crossing reaches a person', () => {
    it('1. Writes a row EVERY holder of the audience permission can see', async () => {
      // The assertion the finding asks for. Not "was it emitted" — emitting was
      // never the failure.
      await inApp.deliver(quotaAlert(80));

      const rows = await fx.prisma.notification.findMany({
        orderBy: { recipientId: 'asc' },
      });

      expect(
        rows.map((row) => row.recipientId).sort(compareAlphabetically),
      ).toEqual(
        ADMINS.map((admin) => admin.userId).sort(compareAlphabetically),
      );
      expect(rows[0].title).toBe('AI budget 80% used');
      expect(rows[0].organizationId).toBe(ORG);
      // Unread, which is what makes it a notification rather than a log line.
      expect(rows[0].readAt).toBeNull();
    });

    it('2. Stores the ORIGINATING type, not the transport subject', async () => {
      // The latent bug here. `type` used to be written as
      // `NOTIFICATION_PATTERNS.createInApp`, identical on every row — harmless with
      // one producer and a blocker with two, because `?type=` would match
      // everything against everything and preference resolution keys on it, so
      // a user could turn EVERYTHING off and nothing in between.
      await inApp.deliver(quotaAlert(80));

      const [row] = await fx.prisma.notification.findMany();

      expect(row.type).toBe(NOTIFICATION_TYPES.quotaThreshold);
      expect(row.type).not.toContain('in_app');
    });

    it('3. Carries the OPERATIONAL consequence, not just the percentage', async () => {
      // api-endpoints-plan is explicit: the 80% message must say what happens
      // at 100%, because at a 70-80% deflection rate the cap is a 3-5x queue
      // spike rather than a billing footnote. A bare percentage reads as noise.
      await inApp.deliver(quotaAlert(80));

      const [row] = await fx.prisma.notification.findMany();
      expect(row.body).toContain('route to your agents');
    });

    it('4. Resolves the audience from the PERMISSION, not a recipient list', async () => {
      // The producer names "whoever can act on this" because it cannot know who
      // that is. Asserting the argument pins that contract from the consumer's
      // side.
      await inApp.deliver(quotaAlert(80));

      expect(listPermissionHolders).toHaveBeenCalledWith(
        ORG,
        AUDIENCE,
        undefined,
      );
    });
  });

  describe('the audience union', () => {
    const RECIPIENT = ADMINS[0].userId;

    it('5. A `users` audience makes NO permission lookup', async () => {
      // The bug this union exists to prevent. Resolving `ticket.read` holders
      // for a ticket event would tell every agent in the tenant that one of
      // them got a ticket — so the ABSENCE of the call is the assertion.
      listUsersByIds.mockResolvedValue([ADMINS[0]]);

      await inApp.deliver(
        quotaAlert(80, {
          type: NOTIFICATION_TYPES.ticketAssigned,
          audience: { kind: 'users', userIds: [RECIPIENT] },
        }),
      );

      expect(listPermissionHolders).not.toHaveBeenCalled();
      expect(listUsersByIds).toHaveBeenCalledWith(ORG, [RECIPIENT]);

      const rows = await fx.prisma.notification.findMany();
      expect(rows.map((row) => row.recipientId)).toEqual([RECIPIENT]);
    });

    it('6. A `permission` audience still behaves exactly as before', async () => {
      // The regression guard on the one shipped producer.
      await inApp.deliver(quotaAlert(80));

      expect(listPermissionHolders).toHaveBeenCalledTimes(1);
      await expect(fx.prisma.notification.count()).resolves.toBe(2);
    });

    it('7. An EMPTY `users` audience is dropped, not an error', async () => {
      const outcome = await inApp.deliver(
        quotaAlert(80, { audience: { kind: 'users', userIds: [] } }),
      );

      expect(outcome.created).toBe(0);
      expect(listUsersByIds).not.toHaveBeenCalled();
      await expect(fx.prisma.notification.count()).resolves.toBe(0);
    });

    it('8. Never notifies the ACTOR', async () => {
      // An agent who assigns a ticket to themselves must not be told about it.
      // Applied centrally, so a new producer gets it for free rather than
      // having to remember.
      await inApp.deliver(quotaAlert(80, { actorId: ADMINS[0].userId }));

      const rows = await fx.prisma.notification.findMany();

      expect(rows).toHaveLength(1);
      expect(rows[0].recipientId).toBe(ADMINS[1].userId);
    });
  });

  describe('redelivery', () => {
    it('9. Delivering the SAME event twice leaves one row per recipient', async () => {
      // The stream redelivers (ADR 0041), so this is the normal path rather
      // than a rare one. The partial UNIQUE index is the mechanism — and it only
      // works because the producer DERIVES the id.
      const command = quotaAlert(80);

      const first = await inApp.deliver(command);
      const second = await inApp.deliver(command);

      expect(first.created).toBe(2);
      expect(second.created).toBe(0);
      expect(second.duplicates).toBe(2);

      await expect(fx.prisma.notification.count()).resolves.toBe(2);
    });

    it('10. Treats a DIFFERENT threshold as a different notification', async () => {
      await inApp.deliver(quotaAlert(80));
      await inApp.deliver(quotaAlert(100));

      await expect(fx.prisma.notification.count()).resolves.toBe(4);
    });

    it('11. Treats a NEW CYCLE as a new notification', async () => {
      // The cycle is inside the event id, so a billing reset re-arms every
      // threshold with no extra bookkeeping.
      await inApp.deliver(quotaAlert(80));
      await inApp.deliver(
        quotaAlert(80, {
          eventId: quotaThresholdEventId(
            ORG,
            new Date('2026-09-01T00:00:00.000Z'),
            80,
          ),
        }),
      );

      await expect(fx.prisma.notification.count()).resolves.toBe(4);
    });

    it('12. Two rows with a NULL event id both insert — the PARTIAL index', async () => {
      // The whole purpose of `WHERE event_id IS NOT NULL`. Most rows carry no
      // event id at all, and an index that enrolled them would be large, would
      // depend on an engine treating NULLs as distinct, and would break the
      // moment anything relied on the opposite.
      await fx.prisma.notification.createMany({
        data: [
          {
            organizationId: ORG,
            recipientId: ADMINS[0].userId,
            type: NOTIFICATION_TYPES.ticketAssigned,
            title: 'First',
            eventId: null,
          },
          {
            organizationId: ORG,
            recipientId: ADMINS[0].userId,
            type: NOTIFICATION_TYPES.ticketAssigned,
            title: 'Second',
            eventId: null,
          },
        ],
      });

      await expect(fx.prisma.notification.count()).resolves.toBe(2);
    });

    it('13. Every object the seeder names exists, read from its SQL', async () => {
      // Without this, the idempotency tests above pass on the service-layer
      // catch alone and prove nothing about the constraint they claim to
      // exercise — Prisma cannot express `WHERE`, so nothing else would.
      const names = seederObjectNames(
        readFileSync(
          join(__dirname, '../../src/modules/prisma/database.seeder.ts'),
          'utf8',
        ),
      );

      expect(names).toEqual(
        expect.arrayContaining([
          'notifications_event_key',
          'notifications_open_group_key',
        ]),
      );
      await expect(missingObjects(fx.prisma, names)).resolves.toEqual([]);
    });
  });

  describe('one open group per person', () => {
    const grouped = (eventId: string) =>
      quotaAlert(80, { eventId, groupKey: 'quota:org-1' });

    it('13b. Two events for one group delivered together make ONE row each', async () => {
      // Two parallel `persist()` calls: both find no open group, the unique
      // open-group key refuses the second insert, and it collapses instead.
      await Promise.all([
        inApp.deliver(grouped('a')),
        inApp.deliver(grouped('b')),
      ]);

      const rows = await fx.prisma.notification.findMany();
      expect(rows.map((row) => row.groupCount)).toEqual([2, 2]);
    });

    it('13c. A redelivered event is still a duplicate, not a second count', async () => {
      await inApp.deliver(grouped('a'));
      await inApp.deliver(grouped('b'));
      await inApp.deliver(grouped('a'));

      const rows = await fx.prisma.notification.findMany();
      expect(rows.map((row) => row.groupCount)).toEqual([2, 2]);
    });

    it('13d. An archived unread group doesn’t block a new one', async () => {
      await inApp.deliver(grouped('a'));
      await fx.prisma.notification.updateMany({
        data: { archivedAt: new Date() },
      });

      await inApp.deliver(grouped('b'));

      const open = await fx.prisma.notification.findMany({
        where: { archivedAt: null },
      });
      expect(open.map((row) => row.groupCount)).toEqual([1, 1]);
      await expect(fx.prisma.notification.count()).resolves.toBe(4);
    });

    it('13e. The clean-up ungroups the older duplicates, then the key builds', async () => {
      // What the race left before the key existed: two open rows of one
      // group. The schema step keeps the newest as the group.
      await fx.prisma.$executeRawUnsafe(
        'DROP INDEX IF EXISTS "notifications_open_group_key"',
      );
      const recipientId = ADMINS[0].userId;
      const row = (title: string, createdAt: Date) => ({
        organizationId: ORG,
        recipientId,
        type: NOTIFICATION_TYPES.ticketMessageCreated,
        title,
        groupKey: 'ticket:t1:message',
        createdAt,
      });
      await fx.prisma.notification.createMany({
        data: [
          row('Older', new Date('2026-10-24T10:00:00Z')),
          row('Newer', new Date('2026-10-24T10:00:01Z')),
        ],
      });

      await fx.moduleRef.get(DatabaseSeeder).seed();

      const rows = await fx.prisma.notification.findMany({
        orderBy: { createdAt: 'asc' },
      });
      expect(rows.map((one) => [one.title, one.groupKey])).toEqual([
        ['Older', null],
        ['Newer', 'ticket:t1:message'],
      ]);
      const indexes = await fx.prisma.$queryRawUnsafe<{ indexname: string }[]>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'notifications'`,
      );
      const names = indexes.map((one) => one.indexname);
      expect(names).toContain('notifications_open_group_key');
      expect(names).not.toContain('notifications_group_idx');
    });
  });

  describe('whose clock', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('13b. `created_at` is Postgres’s time, even when this service’s clock is an hour ahead', async () => {
      // Marking all read compares it with the time Postgres counted: from
      // this service's clock, a skew would leave a counted row unread.
      const real = Date.now();
      jest.useFakeTimers({ now: real + 3_600_000, advanceTimers: true });
      await inApp.deliver(quotaAlert(80));
      jest.useRealTimers();

      const rows = await fx.prisma.$queryRaw<{ skew: number }[]>`
        SELECT abs(extract(epoch FROM now() - created_at))::float AS skew
        FROM notifications`;
      expect(rows).toHaveLength(ADMINS.length);
      for (const { skew } of rows) expect(skew).toBeLessThan(60);
    });
  });

  describe('email as a second channel', () => {
    it('14. Emails a CRITICAL alert, so 100% is not merely available to read', async () => {
      // An in-app row that sits unread until someone opens the app is a record
      // of a warning, not a warning. RDM §1.14 gives 100% `CRITICAL` precisely
      // so it bypasses quiet hours.
      await inApp.deliver(quotaAlert(100));

      expect(sendEmail).toHaveBeenCalledTimes(2);
      const [command] = sendEmail.mock.calls[0] as [
        { to: string; data: { headline: string; detail: string } },
      ];
      expect(command.to).toBe(ADMINS[0].email);
      expect(command.data.headline).toBe('AI budget 100% used');
      expect(command.data.detail).toContain('route to your agents');
    });

    it('14b. **Each recipient’s send carries the EVENT id and its OWN user id**', async () => {
      // The send's identity. `EmailService` derives the provider idempotency
      // key and the `Message-ID` from `sendId` plus `recipientUserId`: the
      // event id makes the header reproducible from the event, and the
      // recipient keeps two people's sends of one event from sharing a key —
      // which the provider refuses for every recipient after the first.
      // Asserted HERE because every suite spies `send`, so the adapter's own
      // spec cannot see what this caller passes it.
      const command = quotaAlert(100);

      await inApp.deliver(command);

      const calls = sendEmail.mock.calls as unknown as [
        { sendId: string; to: string },
        { recipientUserId?: string },
      ][];
      expect(calls.map(([sent]) => sent.sendId)).toEqual([
        command.eventId,
        command.eventId,
      ]);
      expect(
        new Set(calls.map(([, options]) => options.recipientUserId)),
      ).toEqual(new Set(ADMINS.map((admin) => admin.userId)));
    });

    it('15. Does not RE-EMAIL on a redelivery', async () => {
      // The row is the idempotency record for both channels, which is why it is
      // written first. Without this, a NATS retry storm becomes a mail storm.
      const command = quotaAlert(100);

      await inApp.deliver(command);
      sendEmail.mockClear();
      await inApp.deliver(command);

      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('16. Still writes the ROW when the mail transport fails', async () => {
      // The channels degrade independently. Losing email must not lose the
      // notification — and the in-app row is the one that survives a restart.
      sendEmail.mockRejectedValue(new Error('the email provider is down'));

      const outcome = await inApp.deliver(quotaAlert(100));

      expect(outcome.created).toBe(2);
      expect(outcome.emailed).toBe(0);
      await expect(fx.prisma.notification.count()).resolves.toBe(2);
    });
  });

  describe('delivery records', () => {
    it('17. Writes an IN_APP delivery row for every notification', async () => {
      // Even though the in-app channel cannot fail: this table answers "was I
      // notified at all, and on what", and a channel missing from it reads as
      // one that was never tried.
      await inApp.deliver(quotaAlert(80));

      const deliveries = await fx.prisma.notificationDelivery.findMany({
        where: { channel: NotificationChannel.IN_APP },
      });

      expect(deliveries).toHaveLength(2);
      expect(deliveries[0].status).toBe(DeliveryStatus.SENT);
    });

    it('18. Records the provider message id on a sent email', async () => {
      // Captured now because it cannot be recovered later: it is what
      // correlates a bounce webhook back to the row that sent the mail, and
      // nothing consumes those webhooks yet.
      await inApp.deliver(quotaAlert(100));

      const deliveries = await fx.prisma.notificationDelivery.findMany({
        where: { channel: NotificationChannel.EMAIL },
      });

      // One per recipient, in no particular order: the query has none.
      // The address AT SEND TIME, snapshotted — preserved if the user later
      // changes it, so the record still says where the mail actually went.
      expect(deliveries.map(({ target }) => target).sort()).toEqual(
        ADMINS.map(({ email }) => email).sort(),
      );
      for (const delivery of deliveries) {
        expect(delivery.status).toBe(DeliveryStatus.SENT);
        expect(delivery.providerMessageId).toBe('<sent-1@synapsedesk>');
      }
    });

    it('19. Records FAILED with the error when the transport throws', async () => {
      sendEmail.mockRejectedValue(new Error('the email provider is down'));

      await inApp.deliver(quotaAlert(100));

      const [delivery] = await fx.prisma.notificationDelivery.findMany({
        where: { channel: NotificationChannel.EMAIL },
      });

      expect(delivery.status).toBe(DeliveryStatus.FAILED);
      expect(delivery.errorLog).toContain('the email provider is down');
    });

    it('20. Writes SKIPPED with a REASON when a preference disables the channel', async () => {
      // **The auditable-drop rule.** "I never got notified" is unanswerable
      // without this, and it is the single most common support question this
      // feature will generate.
      await fx.prisma.notificationPreference.create({
        data: {
          userId: ADMINS[0].userId,
          organizationId: ORG,
          type: NOTIFICATION_TYPES.quotaThreshold,
          channel: NotificationChannel.EMAIL,
          isEnabled: false,
        },
      });

      await inApp.deliver(quotaAlert(100));

      const skipped = await fx.prisma.notificationDelivery.findMany({
        where: { status: DeliveryStatus.SKIPPED },
      });

      expect(skipped).toHaveLength(1);
      expect(skipped[0].skipReason).toBe(DeliverySkipReason.USER_PREFERENCE);
      // Not counted as an attempt: a skip is not a failed try, and counting it
      // as one would make a user with quiet hours look like a bouncing address.
      expect(skipped[0].attempts).toBe(0);

      // The OTHER admin still got theirs — one user's preference is not a
      // tenant-wide mute.
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it('21. A DIGEST of OFF suppresses the channel too', async () => {
      await fx.prisma.notificationPreference.create({
        data: {
          userId: ADMINS[0].userId,
          organizationId: ORG,
          type: NOTIFICATION_TYPES.quotaThreshold,
          channel: NotificationChannel.EMAIL,
          isEnabled: true,
          digest: DigestMode.OFF,
        },
      });

      await inApp.deliver(quotaAlert(100));

      const skipped = await fx.prisma.notificationDelivery.findMany({
        where: { status: DeliveryStatus.SKIPPED },
      });
      expect(skipped).toHaveLength(1);
    });

    it('22. Deleting a notification CASCADES its delivery rows', async () => {
      await inApp.deliver(quotaAlert(80));
      const [row] = await fx.prisma.notification.findMany();

      await fx.prisma.notification.delete({ where: { id: row.id } });

      await expect(
        fx.prisma.notificationDelivery.count({
          where: { notificationId: row.id },
        }),
      ).resolves.toBe(0);
    });

    it('23. One row per channel per notification — a retry UPSERTS', async () => {
      const command = quotaAlert(100);

      await inApp.deliver(command);
      await inApp.deliver(command);

      const perNotification = await fx.prisma.notificationDelivery.groupBy({
        by: ['notificationId', 'channel'],
        _count: true,
      });

      expect(perNotification.every((group) => group._count === 1)).toBe(true);
    });
  });

  describe('real-time', () => {
    it('24. Publishes `notification.created` for the socket to relay', async () => {
      await inApp.deliver(quotaAlert(80));

      const created = fx.emitted.filter(
        (event) => event.pattern === NOTIFICATION_REALTIME_PATTERNS.created,
      );

      expect(created).toHaveLength(2);
      const payload = created[0].payload as { recipientId: string };
      // Per RECIPIENT, because the gateway fans it into `user:{id}` — one event
      // carrying a list would either need the gateway to loop or would reach
      // the wrong rooms.
      expect(ADMINS.map((admin) => admin.userId)).toContain(
        payload.recipientId,
      );
    });

    it('25. Publishes NOTHING for a duplicate — the toast is not repeated', async () => {
      const command = quotaAlert(80);

      await inApp.deliver(command);
      fx.emitted.length = 0;
      await inApp.deliver(command);

      expect(fx.emitted).toHaveLength(0);
    });
  });

  describe('degraded inputs', () => {
    it('26. Writes NOTHING when nobody holds the audience permission', async () => {
      // A real configuration, and worth a log line: it means the person who
      // would upgrade the plan will never hear about the cap.
      listPermissionHolders.mockResolvedValue([]);

      const outcome = await inApp.deliver(quotaAlert(80));

      expect(outcome).toEqual({
        recipients: 0,
        created: 0,
        grouped: 0,
        duplicates: 0,
        emailed: 0,
        // Zero rather than absent: an exhaustive `toEqual` is what noticed the
        // channel had been added, which is the point of asserting the whole
        // shape rather than the fields this test cares about.
        pushed: 0,
      });
      await expect(fx.prisma.notification.count()).resolves.toBe(0);
    });

    it('**27. An auth outage is retried, and the notification arrives once auth answers, exactly once**', async () => {
      // The real lookup, against a gRPC client that fails once and then
      // answers. It used to answer an empty audience on failure, which acked
      // the message and lost the notification although JetStream would have
      // redelivered it (ADR 0041).
      const authReference = fx.moduleRef.get(AuthReferenceService);
      const real = Reflect.get(authReference, 'userService') as unknown;
      const holders = jest
        .fn()
        .mockReturnValueOnce(throwError(() => new Error('14 UNAVAILABLE')))
        .mockReturnValue(of({ items: ADMINS }));
      Reflect.set(authReference, 'userService', {
        listPermissionHolders: holders,
      });
      listPermissionHolders.mockImplementation(function (
        this: AuthReferenceService,
        ...args: Parameters<AuthReferenceService['listPermissionHolders']>
      ) {
        return AuthReferenceService.prototype.listPermissionHolders.apply(
          this,
          args,
        );
      });
      const controller = fx.moduleRef.get(NotificationsController);
      const alert = quotaAlert(100);

      try {
        // The first delivery fails as a retry, not a parked message.
        const first = controller.handleInAppNotification(alert);
        await expect(first).rejects.toThrow(
          `Could not resolve '${AUDIENCE}' holders for ${ORG}`,
        );
        await expect(first).rejects.not.toBeInstanceOf(UnprocessableMessage);
        await expect(fx.prisma.notification.count()).resolves.toBe(0);
        expect(sendEmail).not.toHaveBeenCalled();

        // The redelivery, once auth answers: one row per holder.
        await controller.handleInAppNotification(alert);
        await expect(fx.prisma.notification.count()).resolves.toBe(
          ADMINS.length,
        );
        const sent = sendEmail.mock.calls.length;

        // A further redelivery (an ack lost after the work) adds nothing.
        await controller.handleInAppNotification(alert);
        await expect(fx.prisma.notification.count()).resolves.toBe(
          ADMINS.length,
        );
        expect(sendEmail.mock.calls.length).toBe(sent);
      } finally {
        Reflect.set(authReference, 'userService', real);
      }
    });

    it('**28. One recipient failing is told on the redelivery**, and the others once', async () => {
      const controller = fx.moduleRef.get(NotificationsController);
      const alert = quotaAlert(100);
      const restore = failNextCreate(fx.prisma, 'notification');
      try {
        await expect(controller.handleInAppNotification(alert)).rejects.toThrow(
          /didn't reach recipient [\w-]+$/,
        );
      } finally {
        restore();
      }
      // The other one has been told already.
      await expect(fx.prisma.notification.count()).resolves.toBe(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);

      await controller.handleInAppNotification(alert);
      await controller.handleInAppNotification(alert);

      const rows = await fx.prisma.notification.findMany();
      expect(
        rows.map((row) => row.recipientId).sort(compareAlphabetically),
      ).toEqual(
        ADMINS.map((admin) => admin.userId).sort(compareAlphabetically),
      );
      expect(sendEmail).toHaveBeenCalledTimes(ADMINS.length);
    });

    it('**28a. The database down for the first delivery: everyone is told by the second**, once', async () => {
      const controller = fx.moduleRef.get(NotificationsController);
      const alert = quotaAlert(100);
      const refused = () => Promise.reject(new Error('connection refused'));
      const model = new Proxy({}, { get: () => refused });
      const down = jest
        .spyOn(fx.prisma, 'scoped')
        .mockReturnValue(new Proxy({}, { get: () => model }) as never);
      try {
        await expect(controller.handleInAppNotification(alert)).rejects.toThrow(
          "didn't reach",
        );
      } finally {
        down.mockRestore();
      }
      expect(sendEmail).not.toHaveBeenCalled();

      await controller.handleInAppNotification(alert);

      await expect(fx.prisma.notification.count()).resolves.toBe(ADMINS.length);
      expect(sendEmail).toHaveBeenCalledTimes(ADMINS.length);
    });

    it('30. Routes a limit alert through LIMIT_ALERT, not the budget template', async () => {
      // The fan-out used to hardcode `QUOTA_ALERT` — correct while
      // `quota-alert.service.ts` was the only CRITICAL producer, and wrong the
      // moment this phase added two more. A tenant at 100% of their SEATS would
      // have been emailed the AI budget email.
      await inApp.deliver(limitAlert(100));

      expect(sendEmail).toHaveBeenCalledTimes(2);
      const [command] = sendEmail.mock.calls[0] as [
        { template: string; to: string; data: Record<string, unknown> },
      ];
      expect(command.template).toBe(EmailTemplateName.LIMIT_ALERT);
      expect(command.to).toBe(ADMINS[0].email);
      expect(command.data.headline).toBe('Seats 100% used');
    });

    it('31. Routes a failed payment through PAYMENT_FAILED, carrying its own fields', async () => {
      // The dunning fields are the whole reason the template exists, and they
      // live in `data` rather than in the body sentence. Rendered through
      // `QUOTA_ALERT` they are dropped silently: the shapes happen to agree on
      // `{fullName, headline, detail}`, so nothing complains.
      await inApp.deliver(paymentFailed({ nextAttempt: '2026-09-04' }));

      const [command] = sendEmail.mock.calls[0] as [
        { template: string; data: Record<string, unknown> },
      ];
      expect(command.template).toBe(EmailTemplateName.PAYMENT_FAILED);
      expect(command.data.nextAttempt).toBe('2026-09-04');
      expect(command.data).not.toHaveProperty('reason');
    });

    it('32. A FINAL attempt reaches the template with no retry date', async () => {
      // Asserted at the PRODUCER boundary, not only in `renderEmail`. The
      // renderer's own spec proves it omits the retry promise when handed
      // `null`; this proves it is handed `null` — which is the half the
      // hardcoded template broke.
      await inApp.deliver(paymentFailed({ nextAttempt: null }));

      const [command] = sendEmail.mock.calls[0] as [
        { template: string; data: Record<string, unknown> },
      ];
      expect(command.template).toBe(EmailTemplateName.PAYMENT_FAILED);
      expect(command.data.nextAttempt).toBeNull();
    });

    it('33. A type with no email template writes the row and sends nothing', async () => {
      // Six of the nine notification types have no email and should not have
      // one. The exhaustive switch answers `null` for them; what must not
      // happen is one of them being emailed through a billing template because
      // the fan-out has a single hardcoded answer.
      const outcome = await inApp.deliver(planChanged());

      expect(outcome.created).toBe(2);
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('**29. A malformed command is PARKED, not acked away**', async () => {
      // The failure this guards is silent by construction: returning from the
      // handler acks the message, so a command missing its tenant, type or
      // audience used to be destroyed with a log line as the only trace.
      // `UnprocessableMessage` is what tells the runner to park it in the DLQ
      // WITHOUT spending a retry — it can never become valid.
      const controller = fx.moduleRef.get(NotificationsController);
      const malformed = {
        ...quotaAlert(80),
        audience: undefined,
      } as unknown as Parameters<
        NotificationsController['handleInAppNotification']
      >[0];

      await expect(
        controller.handleInAppNotification(malformed),
      ).rejects.toBeInstanceOf(UnprocessableMessage);

      await expect(fx.prisma.notification.count()).resolves.toBe(0);
    });

    it.each([
      ['type', 'billing.refund_issued'],
      ['priority', 'URGENT'],
    ])(
      '**29b. A %s outside its enum is PARKED, naming the value, and never stored**',
      async (field, value) => {
        // A publisher's bug: stored, the row would fail every read of the
        // feed that reaches it, since the read refuses a value outside the
        // enum. The runner logs the message at ERROR as it parks it.
        const controller = fx.moduleRef.get(NotificationsController);
        const command = {
          ...quotaAlert(80),
          [field]: value,
        } as unknown as Parameters<
          NotificationsController['handleInAppNotification']
        >[0];

        const refusal = controller.handleInAppNotification(command);

        await expect(refusal).rejects.toBeInstanceOf(UnprocessableMessage);
        await expect(refusal).rejects.toThrow(`${field} "${value}"`);
        await expect(fx.prisma.notification.count()).resolves.toBe(0);
      },
    );
  });
});
