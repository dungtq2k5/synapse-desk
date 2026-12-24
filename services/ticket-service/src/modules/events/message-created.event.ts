import {
  TICKET_PATTERNS,
  ticketMessageGroupKey,
  type TicketMessageCreatedEvent,
} from '@synapsedesk/contracts';
import type { Ticket, TicketMessage } from '../../generated/prisma/client';

/** What a message's event says of its ticket. */
export type NotifiableTicket = Pick<
  Ticket,
  'id' | 'organizationId' | 'ticketNumber' | 'authorId' | 'currentAssigneeId'
>;

/** `ticket.message_created`, for a stored message. */
export function createdEvent(
  ticket: NotifiableTicket,
  message: TicketMessage,
): TicketMessageCreatedEvent {
  return {
    pattern: TICKET_PATTERNS.messageCreated,
    organizationId: ticket.organizationId,
    ticketId: message.ticketId,
    ticketNumber: Number(ticket.ticketNumber),
    occurredAt: new Date().toISOString(),
    messageId: message.id,
    senderId: message.senderId,
    requesterId: ticket.authorId,
    assigneeId: ticket.currentAssigneeId,
    isAiGenerated: message.isAiGenerated,
    isInternalNote: message.isInternalNote,
    // Computed by the shared helper, never assembled here. Domain E groups on
    // exact string equality, and a second spelling would produce a duplicate
    // notification group nobody would notice until a user complained.
    groupKey: ticketMessageGroupKey(message.ticketId),
  };
}
