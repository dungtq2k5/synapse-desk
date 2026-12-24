import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import type { NatsConnection } from '@nats-io/transport-node';
import { firstValueFrom, from, lastValueFrom, timeout } from 'rxjs';
import { GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
import { TicketDomainEvent } from '@synapsedesk/contracts';
import { formatErrorMsg, NATS_CLIENT } from '@synapsedesk/nest-common';

/**
 * Publishes Domain B's domain events.
 *
 * Fire-and-forget, exactly like `AuditPublisher` and `NotificationPublisher`
 * before it — and for the same reason: a ticket that was created is created,
 * whether or not the broker was reachable to say so. Failing the write because
 * the announcement failed would trade a durable fact for a transient one.
 *
 * The trade-off is explicit and inherited from those two: NATS core is
 * at-most-once, so events CAN be lost while the broker is down. Everything
 * downstream is a projection or a notification, both of which tolerate a hole;
 * nothing reconstructs state from this stream. If something ever needs to,
 * JetStream plus a durable consumer is the upgrade — to both ends, not to this
 * one.
 */
@Injectable()
export class TicketEventPublisher {
  private readonly logger = new Logger(TicketEventPublisher.name);

  constructor(@Inject(NATS_CLIENT) private readonly client: ClientProxy) {}

  /**
   * Takes the WHOLE event, pattern included, rather than `(pattern, payload)`.
   *
   * That is what makes the discriminated union do its job: TypeScript checks
   * the payload against the pattern in the same object, so publishing a
   * `created` event with an `assignedToId` is a compile error. Split into two
   * arguments, the two would only be correlated by convention.
   */
  publish(event: TicketDomainEvent): void {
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
   * Resolves once the broker has them; whether a consumer was up to read them
   * is NATS core's at-most-once, as for {@link publish}.
   *
   * @throws when it can't be reached or doesn't confirm in time: send them again.
   *
   * @example await this.events.publishConfirmed([created, escalated]);
   */
  async publishConfirmed(events: TicketDomainEvent[]): Promise<void> {
    for (const event of events) {
      await lastValueFrom(this.client.emit(event.pattern, event), {
        defaultValue: undefined,
      });
    }
    // An emit resolves once the event is buffered. A flush is the broker's own
    // answer, and while reconnecting it waits, hence the timeout.
    await firstValueFrom(
      from(this.client.unwrap<NatsConnection>().flush()).pipe(
        timeout(GRPC_DEADLINE_MS),
      ),
    );
  }
}
