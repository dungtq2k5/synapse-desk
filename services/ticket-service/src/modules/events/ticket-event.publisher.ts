import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  type DurableTicketEvent,
  isDurableTicketEvent,
  type TicketDomainEvent,
  ticketEventId,
} from '@synapsedesk/contracts';
import {
  formatErrorMsg,
  JetStreamPublisher,
  NATS_CLIENT,
} from '@synapsedesk/nest-common';

/**
 * Publishes Domain B's domain events.
 *
 * A ticket that was created is created, whether or not the broker was reachable
 * to say so, so a failed {@link publish} is logged and never fails the write.
 *
 * The events somebody is told about go over JetStream and wait for
 * notification-service when it's down; the rest are core NATS, for whoever is
 * connected now. Lost with the BROKER down, either way, unless they went through
 * {@link publishConfirmed}.
 */
@Injectable()
export class TicketEventPublisher {
  private readonly logger = new Logger(TicketEventPublisher.name);

  constructor(
    @Inject(NATS_CLIENT) private readonly client: ClientProxy,
    private readonly jetstream: JetStreamPublisher,
  ) {}

  /**
   * Takes the WHOLE event, pattern included, rather than `(pattern, payload)`.
   *
   * That is what makes the discriminated union do its job: TypeScript checks
   * the payload against the pattern in the same object, so publishing a
   * `created` event with an `assignedToId` is a compile error. Split into two
   * arguments, the two would only be correlated by convention.
   */
  publish(event: TicketDomainEvent): void {
    if (isDurableTicketEvent(event)) {
      this.jetstream.publish(
        event.pattern,
        asRecord(event),
        ticketEventId(event),
      );
      return;
    }
    // `emit()` returns a COLD observable — nothing is published until something
    // subscribes. Omitting the `.subscribe()` is the classic silent failure
    // with this API: no error, no message, no clue.
    this.client.emit(event.pattern, event).subscribe({
      error: (error: unknown) =>
        this.logger.error(
          `Failed to publish ${event.pattern} for ticket ${event.ticketId}: ${formatErrorMsg(error)}`,
        ),
    });
  }

  /**
   * Publishes events that must not be lost with the broker down, in order.
   * Resolves once the broker has stored them all.
   *
   * @throws when it can't be reached or doesn't confirm in time: send them again.
   *
   * @example await this.events.publishConfirmed([created, escalated]);
   */
  async publishConfirmed(events: DurableTicketEvent[]): Promise<void> {
    for (const event of events) {
      await this.jetstream.publishConfirmed(
        event.pattern,
        asRecord(event),
        ticketEventId(event),
      );
    }
  }
}

/**
 * As Nest's own client writes it: the gateway reads these subjects with
 * `@EventPattern`, which hands a bare event to its handler as `undefined`.
 */
function asRecord(event: DurableTicketEvent) {
  return { pattern: event.pattern, data: event };
}
