import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { TicketStatus } from '@synapsedesk/contracts';
import {
  assertKnownStatus,
  assertTransition,
  transitionSideEffects,
} from './ticket-state';
import { editWindowEnd } from './edit-window';

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError();
  }
  throw new Error('expected a refusal');
};

describe('the ticket state machine', () => {
  it('**allows a legal edge, and refuses an illegal one naming every legal move**', () => {
    expect(() =>
      assertTransition(TicketStatus.NEW, TicketStatus.OPEN),
    ).not.toThrow();
    expect(
      refusal(() => assertTransition(TicketStatus.NEW, TicketStatus.CLOSED)),
    ).toEqual({
      code: status.ABORTED,
      message:
        'Cannot move a ticket from NEW to CLOSED. Legal from NEW: OPEN, ESCALATED.',
    });
  });

  it('a status with no row in the table has no legal moves, and says so', () => {
    expect(
      refusal(() =>
        assertTransition('ARCHIVED' as TicketStatus, TicketStatus.OPEN),
      ),
    ).toEqual({
      code: status.ABORTED,
      message:
        'Cannot move a ticket from ARCHIVED to OPEN. Legal from ARCHIVED: none.',
    });
  });

  it('reads a known status, and refuses any other string by name', () => {
    expect(assertKnownStatus('RESOLVED')).toBe(TicketStatus.RESOLVED);
    expect(refusal(() => assertKnownStatus('DONE'))).toEqual({
      code: status.INVALID_ARGUMENT,
      message: "'DONE' is not a valid ticket status",
    });
  });

  it('**stamps resolution and escalation, and a reopen clears only the resolution**', () => {
    expect(
      transitionSideEffects(TicketStatus.RESOLVED).resolvedAt,
    ).toBeInstanceOf(Date);
    expect(
      transitionSideEffects(TicketStatus.ESCALATED).escalatedAt,
    ).toBeInstanceOf(Date);
    expect(transitionSideEffects(TicketStatus.OPEN)).toEqual({
      resolvedAt: null,
    });
    expect(transitionSideEffects(TicketStatus.CLOSED)).toEqual({});
    expect(transitionSideEffects(TicketStatus.PENDING_AGENT)).toEqual({});
  });
});

describe('the edit window', () => {
  const openedAt = new Date('2026-12-11T10:00:00Z');

  it('**ends its minutes after opening, while that is still ahead**', () => {
    expect(
      editWindowEnd(openedAt, 5, new Date('2026-12-11T10:04:59Z')),
    ).toEqual(new Date('2026-12-11T10:05:00Z'));
  });

  it('**is over at its end, not a moment later**', () => {
    expect(
      editWindowEnd(openedAt, 5, new Date('2026-12-11T10:05:00Z')),
    ).toBeNull();
    expect(
      editWindowEnd(openedAt, 5, new Date('2026-12-11T11:00:00Z')),
    ).toBeNull();
  });
});
