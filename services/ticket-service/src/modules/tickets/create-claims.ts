import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  CREATE_CLAIM_POLL_MS,
  CREATE_CLAIM_RETENTION_MS,
  CREATE_CLAIM_STALE_MS,
  CREATE_CLAIM_WAIT_MS,
} from '@synapsedesk/contracts';
import type {
  PrismaService,
  ScopedClient,
  ScopedTransaction,
} from '../prisma/prisma.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One question: whose, in which organization, and the client's id for it. */
export type ClaimKey = {
  organizationId: string;
  authorId: string;
  clientRequestId: string;
};

/** What taking a claim came to: this create's to make, or a ticket made. */
export type Claim = { mine: true } | { mine: false; ticketId: string };

/**
 * Takes the claim on a question before any of its files is confirmed.
 *
 * - Free: it's this create's (`mine`).
 * - Held with a ticket: that ticket (a retry after the commit).
 * - Held without one: the first create is still confirming its files, so this
 *   waits for its ticket, up to {@link CREATE_CLAIM_WAIT_MS}, then answers
 *   `ABORTED` "still being sent". Held past {@link CREATE_CLAIM_STALE_MS}, its
 *   create died, and the claim is taken over.
 *
 * @example const claim = await takeClaim(db, { organizationId, authorId, clientRequestId });
 */
export async function takeClaim(
  db: ScopedClient,
  key: ClaimKey,
): Promise<Claim> {
  if (!UUID.test(key.clientRequestId)) {
    throw new RpcException({
      code: status.INVALID_ARGUMENT,
      message: 'A client request id must be a UUID',
    });
  }
  const deadline = Date.now() + CREATE_CLAIM_WAIT_MS;
  for (;;) {
    const { count } = await db.ticketCreateClaim.createMany({
      data: [key],
      skipDuplicates: true,
    });
    if (count === 1) return { mine: true };

    const held = await db.ticketCreateClaim.findUnique({
      where: { organizationId_authorId_clientRequestId: key },
      select: { ticketId: true },
    });
    // Swept between the insert and the read: try the insert again.
    if (!held) continue;
    if (held.ticketId) return { mine: false, ticketId: held.ticketId };
    if (await takeOverStale(db, key)) return { mine: true };

    if (Date.now() + CREATE_CLAIM_POLL_MS > deadline) {
      throw new RpcException({
        code: status.ABORTED,
        message: 'This question is still being sent',
      });
    }
    await new Promise((resolve) => setTimeout(resolve, CREATE_CLAIM_POLL_MS));
  }
}

/**
 * A claim with no ticket past {@link CREATE_CLAIM_STALE_MS}, taken over in one
 * conditional update: of two finding it stale at once, exactly one gets it.
 * On the database's clock, the one `claimed_at` was written with.
 */
async function takeOverStale(
  db: ScopedClient,
  key: ClaimKey,
): Promise<boolean> {
  const taken = await db.$executeRaw`
    UPDATE ticket_create_claims
       SET claimed_at = now()
     WHERE organization_id = ${key.organizationId}::uuid
       AND author_id = ${key.authorId}::uuid
       AND client_request_id = ${key.clientRequestId}::uuid
       AND ticket_id IS NULL
       AND claimed_at < now() - ${CREATE_CLAIM_STALE_MS} * interval '1 millisecond'`;
  return taken === 1;
}

/**
 * Records the ticket on its claim, inside the transaction that inserts it.
 * `false` when another create took the claim over and finished first: the
 * caller rolls back and answers with that ticket.
 */
export async function finishClaim(
  tx: ScopedTransaction,
  key: ClaimKey,
  ticketId: string,
): Promise<boolean> {
  const { count } = await tx.ticketCreateClaim.updateMany({
    where: { ...key, ticketId: null },
    data: { ticketId },
  });
  return count === 1;
}

/** The ticket a finished claim names: for the create that lost the race. */
export async function claimedTicketId(
  db: ScopedClient,
  key: ClaimKey,
): Promise<string | null> {
  const held = await db.ticketCreateClaim.findUnique({
    where: { organizationId_authorId_clientRequestId: key },
    select: { ticketId: true },
  });
  return held?.ticketId ?? null;
}

/**
 * Deletes claims older than {@link CREATE_CLAIM_RETENTION_MS}: a retry that
 * late is a new question. Across every tenant, for the hourly job.
 *
 * @returns how many were deleted
 */
export async function sweepClaims(
  db: ReturnType<PrismaService['unscoped']>,
): Promise<number> {
  const { count } = await db.ticketCreateClaim.deleteMany({
    where: {
      claimedAt: { lt: new Date(Date.now() - CREATE_CLAIM_RETENTION_MS) },
    },
  });
  return count;
}
