import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { jetstream, jetstreamManager } from '@nats-io/jetstream';
import type { NatsConnection } from '@nats-io/transport-node';
import { randomUUID } from 'node:crypto';
import {
  DURABLE_TICKET_PATTERNS,
  type DurableTicketEvent,
  TICKET_PATTERNS,
  ticketEventId,
  ticketMessageGroupKey,
  TicketStatus,
} from '@synapsedesk/contracts';
import {
  ensureStream,
  JETSTREAM_CONNECTION,
  JETSTREAM_STREAMS,
  JetStreamPublisher,
  MESSAGE_CREATED_CONCURRENCY,
  PullConsumerRunner,
} from '@synapsedesk/nest-common';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { InAppNotificationService } from '../../src/modules/in-app/in-app-notification.service';
import { TicketNotificationConsumer } from '../../src/modules/in-app/ticket-notification.consumer';
import {
  NotificationsController,
  notificationSubscriptions,
} from '../../src/modules/notifications.controller';
import { bootstrapE2eTest } from '../utils/bootstrap';

/** The ticket events over the real stream, from the publish to the feed. */
describe('the TICKETS stream (e2e)', () => {
  const { TICKETS, DLQ } = JETSTREAM_STREAMS;
  const ORG = randomUUID();
  let fx: Awaited<ReturnType<typeof bootstrapE2eTest>>;
  let nats: NatsConnection;
  let runners: PullConsumerRunner<never>[] = [];
  let recipient: string;

  const base = () => ({
    organizationId: ORG,
    ticketId: randomUUID(),
    ticketNumber: 1042,
    occurredAt: new Date().toISOString(),
  });
  const escalated = (): DurableTicketEvent => ({
    ...base(),
    pattern: TICKET_PATTERNS.escalated,
    escalatedAt: new Date().toISOString(),
    departmentId: randomUUID(),
  });
  const message = (): DurableTicketEvent => {
    const ticket = base();
    return {
      ...ticket,
      pattern: TICKET_PATTERNS.messageCreated,
      messageId: randomUUID(),
      senderId: randomUUID(),
      requesterId: randomUUID(),
      assigneeId: null,
      isAiGenerated: false,
      isInternalNote: false,
      groupKey: ticketMessageGroupKey(ticket.ticketId),
    };
  };
  /** As ticket-service publishes it. */
  const publish = (event: DurableTicketEvent, id = ticketEventId(event)) =>
    fx.moduleRef
      .get(JetStreamPublisher)
      .publishConfirmed(
        event.pattern,
        { pattern: event.pattern, data: event },
        id,
      );

  /** notification-service coming up, with a second in place of the real waits. */
  const comeUp = async () => {
    const subscriptions = notificationSubscriptions(
      fx.moduleRef.get(NotificationsController),
      fx.moduleRef.get(TicketNotificationConsumer),
    ).filter(({ subject }) => TICKETS.subjects.includes(subject as never));
    expect(subscriptions).toHaveLength(DURABLE_TICKET_PATTERNS.length);
    runners = subscriptions.map(
      ({ subject, handle, concurrency }) =>
        new PullConsumerRunner({
          connection: nats,
          stream: TICKETS.name,
          durable: `e2e-${subject.replaceAll('.', '-')}`,
          filterSubject: subject,
          handler: handle,
          concurrency,
          backoffMs: [1_000, 1_000, 1_000, 1_000],
        }),
    );
    await Promise.all(runners.map((runner) => runner.start()));
  };
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (let tries = 0; tries < 100; tries += 1) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('Timed out');
  };
  const left = async () =>
    (await (await jetstreamManager(nats)).streams.info(TICKETS.name)).state
      .messages;
  /** Long enough for anything delivered a second time to have landed. */
  const settled = async () => {
    await until(async () => (await left()) === 0);
    await new Promise((resolve) => setTimeout(resolve, 200));
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    nats = fx.moduleRef.get<NatsConnection>(JETSTREAM_CONNECTION);
    const monitor = fx.moduleRef
      .get(ConfigService)
      .getOrThrow<string>('NATS_MONITOR_URL');
    await ensureStream(nats, TICKETS, monitor);
    await ensureStream(nats, DLQ, monitor);
    const auth = fx.moduleRef.get(AuthReferenceService);
    const people = (ids: string[]) =>
      ids.map((userId) => ({
        userId,
        email: `${userId}@example.test`,
        fullName: 'A Person',
      })) as never;
    jest
      .spyOn(auth, 'listUsersByIds')
      .mockImplementation((_org, ids) => Promise.resolve(people(ids)));
    jest
      .spyOn(auth, 'listPermissionHolders')
      .mockImplementation(() => Promise.resolve(people([recipient])));
  });

  beforeEach(async () => {
    await fx.reset();
    recipient = randomUUID();
    await (await jetstreamManager(nats)).streams.purge(TICKETS.name);
  });

  afterEach(async () => {
    // The durables go too: a WorkQueue takes one per subject, and the suites
    // that boot the service declare their own.
    await Promise.all(runners.map((runner) => runner.stop()));
    const manager = await jetstreamManager(nats);
    for (const { name } of await manager.consumers.list(TICKETS.name).next()) {
      await manager.consumers.delete(TICKETS.name, name);
    }
    runners = [];
  });

  afterAll(async () => {
    await (await jetstreamManager(nats)).streams.delete(TICKETS.name);
    await fx.close();
  });

  it('**an escalation while notification-service is down is told when it comes up, once**', async () => {
    const event = escalated();
    await publish(event);
    // Announced again, as a minute later: past the stream's own window, so by
    // another message id.
    await publish(event, `ticket.escalated:${randomUUID()}`);
    await expect(left()).resolves.toBe(2);

    await comeUp();
    await settled();

    const told = await fx.prisma.notification.findMany();
    expect(
      told.map(({ recipientId, eventId }) => [recipientId, eventId]),
    ).toEqual([[recipient, ticketEventId(event)]]);
  });

  it('**one the database refuses is told on its redelivery**', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest
      .spyOn(fx.moduleRef.get(InAppNotificationService), 'deliver')
      .mockRejectedValueOnce(new Error('connection refused'));
    await comeUp();

    await publish(escalated());

    await settled();
    await expect(fx.prisma.notification.count()).resolves.toBe(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('connection refused'),
    );
    warn.mockRestore();
  });

  it.each([
    ['a bare event, not in Nest’s envelope', { ticketId: 't1' }],
    ['one with no tenant', { data: { ...base(), organizationId: '' } }],
  ])('**%s is parked at once**, and holds nothing up', async (_what, body) => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    await comeUp();
    const manager = await jetstreamManager(nats);
    const parked = async () =>
      (
        await manager.streams.info(DLQ.name, {
          subjects_filter: `dlq.${TICKET_PATTERNS.escalated}`,
        })
      ).state.subjects?.[`dlq.${TICKET_PATTERNS.escalated}`] ?? 0;
    const before = await parked();

    await jetstream(nats).publish(
      TICKET_PATTERNS.escalated,
      JSON.stringify(body),
    );
    await publish(escalated());

    await settled();
    await expect(parked()).resolves.toBe(before + 1);
    await expect(fx.prisma.notification.count()).resolves.toBe(1);
    error.mockRestore();
  });

  it(`**${MESSAGE_CREATED_CONCURRENCY} messages are told about at once**, and one that fails is redelivered alone`, async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const seen: string[] = [];
    let held = 0;
    let most = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const consumer = fx.moduleRef.get(TicketNotificationConsumer);
    const handle = consumer.messageCreated.bind(consumer);
    const spy = jest
      .spyOn(consumer, 'messageCreated')
      .mockImplementation(async (event) => {
        const again = seen.includes(event.messageId);
        seen.push(event.messageId);
        most = Math.max(most, (held += 1));
        await gate;
        held -= 1;
        if (event.messageId === failing && !again) throw new Error('once');
        await handle(event);
      });
    const events = Array.from(
      { length: MESSAGE_CREATED_CONCURRENCY + 4 },
      message,
    );
    const failing = (events[2] as { messageId: string }).messageId;
    await comeUp();
    for (const event of events) await publish(event);

    await until(() => held === MESSAGE_CREATED_CONCURRENCY);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(most).toBe(MESSAGE_CREATED_CONCURRENCY);
    release();
    await settled();

    expect(most).toBe(MESSAGE_CREATED_CONCURRENCY);
    expect(seen.filter((id) => id === failing)).toHaveLength(2);
    expect(seen).toHaveLength(events.length + 1);
    await expect(fx.prisma.notification.count()).resolves.toBe(events.length);
    spy.mockRestore();
    warn.mockRestore();
  });

  it('every other subject is told one at a time', () => {
    expect(
      notificationSubscriptions(
        fx.moduleRef.get(NotificationsController),
        fx.moduleRef.get(TicketNotificationConsumer),
      )
        .filter(({ concurrency }) => concurrency !== undefined)
        .map(({ subject }) => subject),
    ).toEqual([TICKET_PATTERNS.messageCreated]);
  });

  it('**a message waiting its turn isn’t taken for lost**, however many are ahead of it', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const consumer = fx.moduleRef.get(TicketNotificationConsumer);
    let calls = 0;
    const spy = jest
      .spyOn(consumer, 'statusChanged')
      .mockImplementation(async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    // 25 at 100 ms, one at a time: two and a half times the second a message
    // may be held unanswered.
    for (let sent = 0; sent < 25; sent += 1) {
      await publish({
        ...base(),
        pattern: TICKET_PATTERNS.statusChanged,
        statusChangeId: randomUUID(),
        fromStatus: TicketStatus.OPEN,
        toStatus: TicketStatus.RESOLVED,
        changedById: randomUUID(),
        requesterId: randomUUID(),
      });
    }
    await comeUp();

    await settled();
    expect(calls).toBe(25);
    spy.mockRestore();
    warn.mockRestore();
  });

  it('keeps an event for a week, and no longer', async () => {
    const { config } = await (
      await jetstreamManager(nats)
    ).streams.info(TICKETS.name);
    expect(config).toMatchObject({
      retention: 'workqueue',
      max_age: 7 * 24 * 60 * 60 * 1e9,
    });
  });
});
