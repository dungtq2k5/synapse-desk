import type { ClientProxy } from '@nestjs/microservices';
import {
  type DurableTicketEvent,
  TICKET_PATTERNS,
  type TicketDomainEvent,
} from '@synapsedesk/contracts';
import type { JetStreamPublisher } from '@synapsedesk/nest-common';
import { EMPTY } from 'rxjs';
import { TicketEventPublisher } from './ticket-event.publisher';

describe('TicketEventPublisher', () => {
  const escalated = {
    pattern: TICKET_PATTERNS.escalated,
    ticketId: 't1',
    escalatedAt: '2026-12-24T09:00:00.000Z',
  } as DurableTicketEvent;
  const changed = {
    pattern: TICKET_PATTERNS.statusChanged,
    ticketId: 't1',
    statusChangeId: 'c1',
  } as DurableTicketEvent;
  const emit = jest.fn();
  const publish = jest.fn();
  const publishConfirmed = jest.fn();
  const publisher = new TicketEventPublisher(
    { emit } as unknown as ClientProxy,
    { publish, publishConfirmed } as unknown as JetStreamPublisher,
  );
  /** What reaches the stream: Nest's envelope, under the id people are told by. */
  const asStored = (event: DurableTicketEvent, id: string) => [
    event.pattern,
    { pattern: event.pattern, data: event },
    id,
  ];

  beforeEach(() => {
    emit.mockReset().mockReturnValue(EMPTY);
    publish.mockReset();
    publishConfirmed.mockReset().mockResolvedValue(undefined);
  });

  it('**an event somebody is told about goes to the stream, and only there**', () => {
    publisher.publish(changed);

    expect(publish.mock.calls).toEqual([
      asStored(changed, 'ticket.status_changed:c1'),
    ]);
    expect(emit).not.toHaveBeenCalled();
  });

  it('any other goes to whoever is connected', () => {
    const created = {
      pattern: TICKET_PATTERNS.created,
      ticketId: 't1',
    } as TicketDomainEvent;
    publisher.publish(created);

    expect(emit.mock.calls).toEqual([[created.pattern, created]]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('**confirmed: resolves once the stream has every event**, in order', async () => {
    await publisher.publishConfirmed([changed, escalated]);

    expect(publishConfirmed.mock.calls).toEqual([
      asStored(changed, 'ticket.status_changed:c1'),
      asStored(escalated, 'ticket.escalated:t1:2026-12-24T09:00:00.000Z'),
    ]);
  });

  it('**confirmed: throws when one isn’t stored**, and sends no later one', async () => {
    publishConfirmed.mockRejectedValue(new Error('no stream'));

    await expect(
      publisher.publishConfirmed([changed, escalated]),
    ).rejects.toThrow('no stream');
    expect(publishConfirmed).toHaveBeenCalledTimes(1);
  });
});
