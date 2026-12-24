import {
  ANSWER_LOST_MS,
  ANSWER_LOST_WINDOW_MS,
  STATUSES_BEFORE_ESCALATION,
} from '@synapsedesk/contracts';
import { Prisma } from '../../generated/prisma/client';
import type {
  PrismaService,
  ScopedTransaction,
} from '../prisma/prisma.service';

/** The most one run hands over; the next minute takes the rest. */
export const HANDOVER_BATCH = 100;

/** A question whose answer never came, and the ticket it is on. */
export type LostAnswer = {
  /** `null` for a conversation's opening question, which no message carries. */
  messageId: string | null;
  id: string;
  organizationId: string;
  ticketNumber: bigint;
  authorId: string;
  currentAssigneeId: string | null;
};

const WAITING = Prisma.sql`t.deleted_at IS NULL
  AND t.status IN (${Prisma.join([...STATUSES_BEFORE_ESCALATION])})`;

/** Asked long enough ago to be lost, and not so long ago that it's gone cold. */
const overdue = (column: Prisma.Sql) =>
  Prisma.sql`${column} < now() - ${ANSWER_LOST_MS} * interval '1 millisecond'
    AND ${column} > now() - ${ANSWER_LOST_WINDOW_MS} * interval '1 millisecond'`;

/** Message `m` has neither the assistant's answer nor an agent's reply. */
const MESSAGE_UNANSWERED = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM ticket_messages r
  WHERE r.ticket_id = t.id AND r.id <> m.id AND NOT r.is_internal_note
    AND r.created_at >= m.created_at
    AND (r.is_ai_generated OR r.sender_id <> t.author_id))`;

/** Nothing was said after the opening: a later question has its own answer. */
const OPENING_UNANSWERED = Prisma.sql`NOT EXISTS (
  SELECT 1 FROM ticket_messages r
  WHERE r.ticket_id = t.id AND NOT r.is_internal_note)`;

const TICKET = Prisma.sql`t.id, t.organization_id AS "organizationId",
  t.ticket_number AS "ticketNumber", t.author_id AS "authorId",
  t.current_assignee_id AS "currentAssigneeId"`;

/**
 * The questions whose answers are lost, across every tenant. Only candidates:
 * {@link claimLost} decides, since an answer may land in between.
 */
export function findLost(
  db: ReturnType<PrismaService['unscoped']>,
): Promise<LostAnswer[]> {
  return db.$queryRaw<LostAnswer[]>`
    (SELECT m.id AS "messageId", ${TICKET}
      FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id
      WHERE ${overdue(Prisma.sql`m.answer_asked_at`)}
        AND ${WAITING} AND ${MESSAGE_UNANSWERED})
    UNION ALL
    (SELECT NULL AS "messageId", ${TICKET}
      FROM tickets t
      WHERE ${overdue(Prisma.sql`t.opening_answer_requested_at`)}
        AND ${WAITING} AND ${OPENING_UNANSWERED})
    LIMIT ${HANDOVER_BATCH}`;
}

/**
 * Locks the ticket until the transaction ends, so no message joins it
 * meanwhile (an insert waits on its ticket's row).
 *
 * @returns whether no person has the ticket yet.
 */
export async function lockWaiting(
  tx: ScopedTransaction,
  ticketId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT t.id FROM tickets t
    WHERE t.id = ${ticketId}::uuid AND ${WAITING}
    FOR UPDATE`;
  return rows.length === 1;
}

/**
 * Takes a lost answer, once: `false` when it was answered, stopped or taken
 * since it was found. Call it after {@link lockWaiting}: a statement of its own
 * sees every reply stored before the lock.
 */
export async function claimLost(
  tx: ScopedTransaction,
  { id, messageId }: LostAnswer,
): Promise<boolean> {
  const taken = messageId
    ? await tx.$executeRaw`
        UPDATE ticket_messages m SET answer_asked_at = NULL
        FROM tickets t
        WHERE m.id = ${messageId}::uuid AND t.id = m.ticket_id
          AND ${overdue(Prisma.sql`m.answer_asked_at`)}
          AND ${MESSAGE_UNANSWERED}`
    : await tx.$executeRaw`
        UPDATE tickets t SET opening_answer_requested_at = NULL
        WHERE t.id = ${id}::uuid
          AND ${overdue(Prisma.sql`t.opening_answer_requested_at`)}
          AND ${OPENING_UNANSWERED}`;
  return taken === 1;
}
