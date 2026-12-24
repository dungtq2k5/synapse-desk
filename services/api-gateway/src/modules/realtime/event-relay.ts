import { Logger } from '@nestjs/common';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import type { RealtimeGateway } from './realtime.gateway';

/** What every consumer that relays NATS events to sockets shares. */
export abstract class EventRelay {
  private readonly logger = new Logger(this.constructor.name);

  constructor(protected readonly gateway: RealtimeGateway) {}

  /**
   * Runs one event's emit and counts it. A failure is logged, never thrown: a
   * dropped frame costs a client one stale view until its next fetch.
   */
  protected relay(
    pattern: Parameters<RealtimeGateway['countEvent']>[0],
    emit: () => void,
  ): void {
    // An unhandled error in a NATS handler takes the process down, and every
    // open socket with it.
    try {
      emit();
      this.gateway.countEvent(pattern);
    } catch (error) {
      this.logger.error(`Failed to relay ${pattern}: ${formatErrorMsg(error)}`);
    }
  }
}
