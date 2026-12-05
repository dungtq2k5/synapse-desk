import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { MAX_PASSWORD_ACCOUNTS_PER_ADDRESS } from '@synapsedesk/contracts';
import type { Prisma } from '../../generated/prisma/client';

/** What a refused invitation acceptance or password reset says. */
export const ACCOUNT_CAP_MESSAGE = `This address already has ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS} accounts with a password, the most one address can have, so another can't be added.`;

/**
 * Whether `email` already holds `MAX_PASSWORD_ACCOUNTS_PER_ADDRESS` accounts
 * with a password, across tenants, holding the address's lock until the
 * caller's transaction ends.
 *
 * **Exact, not soft:** a transaction-scoped advisory lock on the address
 * serializes every writer that checks the cap, so a second one counts only
 * after the first has committed its insert (or rolled back). Call it inside the
 * transaction that writes, before the write. `email` must be normalized, or
 * two spellings of one address take two locks.
 *
 * Registration uses it to answer as for a taken address; the other writers
 * refuse through `refuseOverAccountCap`.
 *
 * @example if (await atAccountCap(tx, 'robin@acme.com')) return { taken }
 */
export async function atAccountCap(
  tx: Prisma.TransactionClient,
  email: string,
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`account-cap:${email}`}, 0))`;
  const accounts = await tx.user.count({
    where: { email, deletedAt: null, passwordHash: { not: null } },
  });
  return accounts >= MAX_PASSWORD_ACCOUNTS_PER_ADDRESS;
}

/**
 * Refuses a new password-bearing account on `email` at the cap, saying why.
 * For writers whose caller has proved they own the address (an invitation
 * token, a reset token), so the sentence reveals nothing they don't hold.
 *
 * @example await refuseOverAccountCap(tx, invitation.email) // throws FAILED_PRECONDITION at the cap
 */
export async function refuseOverAccountCap(
  tx: Prisma.TransactionClient,
  email: string,
): Promise<void> {
  if (await atAccountCap(tx, email)) {
    throw new RpcException({
      code: status.FAILED_PRECONDITION,
      message: ACCOUNT_CAP_MESSAGE,
    });
  }
}
