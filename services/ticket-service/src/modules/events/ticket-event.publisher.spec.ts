import type { ClientProxy } from '@nestjs/microservices';
import {
  TICKET_PATTERNS,
  type TicketDomainEvent,
} from '@synapsedesk/contracts';
import { GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
import { EMPTY, of, throwError } from 'rxjs';
import { TicketEventPublisher } from './ticket-event.publisher';

describe('publishConfirmed', () => {
  const event = {
    pattern: TICKET_PATTERNS.escalated,
    ticketId: 't1',
  } as TicketDomainEvent;
  const emit = jest.fn();
  const flush = jest.fn();
  const publisher = new TicketEventPublisher({
    emit,
    unwrap: () => ({ flush }),
  } as unknown as ClientProxy);

  beforeEach(() => {
    emit.mockReset().mockReturnValue(EMPTY);
    flush.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => jest.useRealTimers());

  it('**resolves once the broker has every event**, in order', async () => {
    emit.mockReturnValueOnce(of(undefined));
    const second = { ...event, ticketId: 't2' };
    await publisher.publishConfirmed([event, second]);
    expect(emit.mock.calls).toEqual([
      [event.pattern, event],
      [event.pattern, second],
    ]);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('**throws when an event can’t be sent**, and sends no later one', async () => {
    emit.mockReturnValue(throwError(() => new Error('Connection lost')));
    await expect(publisher.publishConfirmed([event, event])).rejects.toThrow(
      'Connection lost',
    );
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('**throws when the broker doesn’t confirm in time**', async () => {
    jest.useFakeTimers();
    flush.mockReturnValue(new Promise(() => undefined));
    const sent = expect(publisher.publishConfirmed([event])).rejects.toThrow(
      'Timeout',
    );
    await jest.advanceTimersByTimeAsync(GRPC_DEADLINE_MS);
    await sent;
  });
});
