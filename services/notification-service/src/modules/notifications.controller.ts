import { Injectable, Logger } from '@nestjs/common';
import {
  CreateInAppNotificationCommand,
  type DurableTicketEvent,
  TICKET_PATTERNS,
  type TicketEventOf,
  NOTIFICATION_PATTERNS,
  SendEmailCommand,
  SendSmsCommand,
  NOTIFICATION_TYPE_VALUES,
  NOTIFICATION_PRIORITIES,
} from '@synapsedesk/contracts';
import {
  MESSAGE_CREATED_CONCURRENCY,
  UnprocessableMessage,
  formatErrorMsg,
} from '@synapsedesk/nest-common';
import { InAppNotificationService } from './in-app/in-app-notification.service';
import type { TicketNotificationConsumer } from './in-app/ticket-notification.consumer';
import { EmailService } from './email/email.service';
import { SmsService } from './sms/sms.service';

/**
 * JetStream entry point for Domain E.
 *
 * Fire-and-forget from the publisher's side: a registration must not fail
 * because the email provider is slow, and no caller has anything useful to do with a delivery
 * receipt.
 *
 * **Plain methods, not `@EventPattern` handlers** (ADR 0041). Nest's NATS
 * transport is core-only, so a decorated handler never receives a durable
 * message; `main.ts` runs a `PullConsumerRunner` per subject and calls these
 * directly. What was lost is Nest's routing, which for three subjects is three
 * runners. What was gained is that the ack is explicit and local.
 */
@Injectable()
export class NotificationsController {
  private readonly logger = new Logger(NotificationsController.name);

  constructor(
    private readonly emailService: EmailService,
    private readonly smsService: SmsService,
    private readonly inApp: InAppNotificationService,
  ) {}

  async handleSendEmail(command: SendEmailCommand): Promise<void> {
    await this.dispatch(
      async () => {
        // The message id is discarded on THIS path deliberately: a bare
        // `notification.email.send` has no `notifications` row to attach a
        // delivery record to. Domain E's own fan-out captures it;
        // this subject predates the table and is still used for transactional
        // mail — a password reset is not an in-app notification.
        await this.emailService.send(command);
      },
      `${command.template} email`,
      NOTIFICATION_PATTERNS.sendEmail,
    );
  }

  async handleSendSms(command: SendSmsCommand): Promise<void> {
    await this.dispatch(
      () => this.smsService.send(command),
      `${command.template} SMS`,
      NOTIFICATION_PATTERNS.sendSms,
    );
  }

  /**
   * The subscriber this subject did not have.
   *
   * `NOTIFICATION_PATTERNS.createInApp` was published to from the moment the quota
   * alert existed, on the same reasoning that had `audit.record` emitting
   * before its consumer did: the producer's obligation is real immediately, and
   * retrofitting it across every call site later is far worse than emitting
   * into a quiet subject. This is the other half finally arriving — and the
   * quota alert is what made it urgent, because a cap nobody is warned about
   * arrives as a 3-5x queue spike rather than as a billing notice.
   */
  async handleInAppNotification(
    command: CreateInAppNotificationCommand,
  ): Promise<void> {
    if (!command?.organizationId || !command.audience || !command.type) {
      // Never guessed at. An audience of "everyone" is the one interpretation a
      // malformed command must not receive, and a missing `type` would produce a
      // row no preference can ever silence — worse than no row at all.
      //
      // `UnprocessableMessage` rather than a log and a return: returning ACKS
      // the message, so a malformed command was destroyed with only a log line
      // left. This parks it in the DLQ without spending a retry, which is what
      // that error exists for — `audit.consumer.ts` guards its `eventId` the
      // same way.
      throw new UnprocessableMessage(
        `${NOTIFICATION_PATTERNS.createInApp} arrived without a tenant, a type or an audience`,
      );
    }
    // A value outside its enum is a publisher's bug: stored, it would fail
    // every read of the feed that reaches it. Parked the same way. A missing
    // priority takes the column's default, NORMAL.
    if (!NOTIFICATION_TYPE_VALUES.includes(command.type)) {
      throw new UnprocessableMessage(
        `${NOTIFICATION_PATTERNS.createInApp} arrived with type "${command.type}", which is not one of ${NOTIFICATION_TYPE_VALUES.join(', ')}`,
      );
    }
    if (
      command.priority !== undefined &&
      !NOTIFICATION_PRIORITIES.includes(command.priority)
    ) {
      throw new UnprocessableMessage(
        `${NOTIFICATION_PATTERNS.createInApp} arrived with priority "${String(command.priority)}", which is not one of ${NOTIFICATION_PRIORITIES.join(', ')}`,
      );
    }

    await this.dispatch(
      async () => {
        await this.inApp.deliver(command);
      },
      `in-app '${command.title}'`,
      NOTIFICATION_PATTERNS.createInApp,
    );
  }

  /**
   * Runs one delivery, naming the failure in the log before letting it out.
   *
   * **Rethrows deliberately — that is how a handler asks to be retried.**
   * `PullConsumerRunner` catches, `nak()`s with the backoff delay while
   * deliveries remain, and parks the message in its DLQ subject after
   * `MAX_DELIVER`. Swallowing here would ack a delivery that never happened.
   *
   * @param send - the delivery to attempt
   * @param description - names the message in the log line, e.g. `welcome email`
   * @param subject - the durable subject it arrived on
   */
  private async dispatch(
    send: () => Promise<void>,
    description: string,
    subject: string,
  ): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.logger.error(
        `Failed to deliver ${description} (subject: ${subject}): ${formatErrorMsg(
          error,
        )}`,
      );
      throw error;
    }
  }
}

/**
 * Every durable subject this service consumes, paired with what handles it.
 *
 * **One list, read by both `main.ts` and the bootstrap test.** The decorators
 * these replaced were self-describing — a handler that lost its `@EventPattern`
 * could be caught by reflecting over the class — and a hand-maintained list in
 * `main.ts` would give that property up silently. This keeps it: the test
 * asserts these subjects are exactly the non-audit durable ones, so a subject
 * added to the contract without a runner fails rather than going unconsumed.
 */
export type SubjectSubscription = {
  subject: string;
  /**
   * **`never` is doing real work.** The three handlers take three different
   * command types, and function parameters are contravariant — so a parameter of
   * `never` accepts every handler, while `(command: SendEmailCommand) => …`
   * would accept exactly one. It is what makes them one array.
   *
   * The runner supplies the decoded payload and reasserts the type there.
   */
  handle: (command: never) => Promise<void>;
  /** See `PullConsumerOptions`; one at a time when absent. */
  concurrency?: number;
};

export function notificationSubscriptions(
  controller: NotificationsController,
  tickets: TicketNotificationConsumer,
): SubjectSubscription[] {
  return [
    ticketSubscription(
      TICKET_PATTERNS.assigned,
      (event: TicketEventOf<typeof TICKET_PATTERNS.assigned>) =>
        tickets.ticketAssigned(event),
    ),
    ticketSubscription(
      TICKET_PATTERNS.reassigned,
      (event: TicketEventOf<typeof TICKET_PATTERNS.reassigned>) =>
        tickets.ticketReassigned(event),
    ),
    ticketSubscription(
      TICKET_PATTERNS.escalated,
      (event: TicketEventOf<typeof TICKET_PATTERNS.escalated>) =>
        tickets.ticketEscalated(event),
    ),
    ticketSubscription(
      TICKET_PATTERNS.statusChanged,
      (event: TicketEventOf<typeof TICKET_PATTERNS.statusChanged>) =>
        tickets.statusChanged(event),
    ),
    {
      ...ticketSubscription(
        TICKET_PATTERNS.messageCreated,
        (event: TicketEventOf<typeof TICKET_PATTERNS.messageCreated>) =>
          tickets.messageCreated(event),
      ),
      // No order to lose: core NATS, which carried these before, delivered them
      // side by side, and a group counts them whichever comes first.
      concurrency: MESSAGE_CREATED_CONCURRENCY,
    },
    {
      subject: NOTIFICATION_PATTERNS.sendEmail,
      handle: (command: SendEmailCommand) =>
        controller.handleSendEmail(command),
    },
    {
      subject: NOTIFICATION_PATTERNS.sendSms,
      handle: (command: SendSmsCommand) => controller.handleSendSms(command),
    },
    {
      subject: NOTIFICATION_PATTERNS.createInApp,
      handle: (command: CreateInAppNotificationCommand) =>
        controller.handleInAppNotification(command),
    },
  ] as SubjectSubscription[];
}

/** A ticket event's subscription: it arrives in Nest's envelope, `{pattern, data}`. */
function ticketSubscription<E extends DurableTicketEvent>(
  subject: E['pattern'],
  handle: (event: E) => Promise<void>,
): SubjectSubscription {
  return {
    subject,
    handle: async ({ data }: { data?: E }) => {
      if (!data?.organizationId || !data.ticketId) {
        throw new UnprocessableMessage(
          `${subject} arrived without a tenant or a ticket`,
        );
      }
      await handle(data);
    },
  };
}
