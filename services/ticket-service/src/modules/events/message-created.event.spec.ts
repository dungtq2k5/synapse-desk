import type { TicketMessage } from '../../generated/prisma/client';
import { createdEvent } from './message-created.event';

describe('createdEvent', () => {
  it('**says whose ticket it is and who wrote**, so the other party can be told', () => {
    jest.useFakeTimers({ now: new Date('2026-12-25T00:00:00.000Z') });
    const event = createdEvent(
      {
        id: 't1',
        organizationId: 'org-1',
        ticketNumber: 42n,
        authorId: 'priya',
        currentAssigneeId: 'maya',
      },
      {
        id: 'm1',
        ticketId: 't1',
        senderId: 'maya',
        isAiGenerated: false,
        isInternalNote: true,
      } as TicketMessage,
    );
    jest.useRealTimers();

    expect(event).toEqual({
      pattern: 'ticket.message_created',
      organizationId: 'org-1',
      ticketId: 't1',
      ticketNumber: 42,
      occurredAt: '2026-12-25T00:00:00.000Z',
      messageId: 'm1',
      senderId: 'maya',
      requesterId: 'priya',
      assigneeId: 'maya',
      isAiGenerated: false,
      isInternalNote: true,
      groupKey: 'ticket:t1:message',
    });
  });
});
