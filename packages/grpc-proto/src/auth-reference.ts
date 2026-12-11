/**
 * @file The auth-service reads ticket-service and ingestion-service make the same
 * way: a tenant's analytics range, tenants' timezones, and "does this id
 * resolve".
 */

import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  resolveAnalyticsRangeDays,
  systemContext,
  type CallerContext,
} from '@synapsedesk/contracts';
import { formatErrorMsg, grpcStatusCodeOf } from '@synapsedesk/nest-common';
import { firstValueFrom, timeout } from 'rxjs';
import { GRPC_DEADLINE_MS } from './constants';
import type { OrganizationServiceClient } from './generated/synapsedesk/auth/organization';
import { packRequestContext } from './metadata';

const logger = new Logger('AuthReference');

/**
 * The caller's tenant's analytics window in days, composed against the
 * platform's. Fails closed: an unreadable limit is UNAVAILABLE, never "no
 * limit".
 *
 * @example await readAnalyticsRangeDays(organizations, context) // 90
 */
export async function readAnalyticsRangeDays(
  organizations: OrganizationServiceClient,
  context: CallerContext,
): Promise<number> {
  try {
    const organization = await firstValueFrom(
      organizations
        .getCurrentOrganization({}, packRequestContext(context))
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return resolveAnalyticsRangeDays(organization.maxAnalyticsRangeDays);
  } catch (error) {
    logger.error(
      `Could not read the analytics range limit: ${formatErrorMsg(error)}`,
    );

    throw new RpcException({
      code: status.UNAVAILABLE,
      message: 'Could not verify the analytics range limit',
    });
  }
}

/**
 * Each tenant's IANA timezone, for bucketing by local day. A tenant without
 * one is absent. A failed call is UNAVAILABLE (logged), never an empty map: a
 * rollup or export that went on would bucket every tenant in UTC and keep it.
 *
 * @example await listOrganizationTimezones(organizations, [orgId]) // Map { orgId => 'Asia/Ho_Chi_Minh' }
 */
export async function listOrganizationTimezones(
  organizations: OrganizationServiceClient,
  organizationIds: string[],
): Promise<Map<string, string>> {
  if (organizationIds.length === 0) return new Map();

  try {
    const response = await firstValueFrom(
      organizations
        // A system caller with no tenant: the lookup crosses tenants, and
        // auth-service answers only a job.
        .listOrganizationTimezones(
          { organizationIds },
          packRequestContext(systemContext(null)),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return new Map(
      response.items
        .filter((item) => item.timezone)
        .map((item) => [item.organizationId, item.timezone as string]),
    );
  } catch (error) {
    logger.error(
      `Could not resolve timezones for ${organizationIds.length} tenant(s): ` +
        formatErrorMsg(error),
    );

    throw new RpcException({
      code: status.UNAVAILABLE,
      message: 'Could not resolve the tenants’ time zones',
    });
  }
}

/**
 * The refusal for an id this tenant doesn't hold: the same sentence whether
 * the id is another tenant's or nobody's, so it tells the caller nothing
 * about other tenants. Pass it to {@link assertResolves}.
 *
 * @example notInWorkspace('user', id) // "No user with id '…' in this workspace"
 */
export function notInWorkspace(thing: string, id: string): string {
  return `No ${thing} with id '${id}' in this workspace`;
}

/** {@link notInWorkspace}'s sentence, for the cross-tenant probe to recognize. */
export const NOT_IN_WORKSPACE = /^No [a-z]+ with id '[^']*' in this workspace$/;

/**
 * Runs an auth-service lookup that only has to succeed: NOT_FOUND or
 * PERMISSION_DENIED becomes INVALID_ARGUMENT with the caller's message (the id
 * isn't one this tenant has), and anything else is UNAVAILABLE (logged).
 *
 * @example await assertResolves(() => lookup(id), 'That department does not exist', 'a department');
 */
export async function assertResolves(
  call: () => Promise<unknown>,
  notFoundMessage: string,
  subject: string,
): Promise<void> {
  try {
    await call();
  } catch (error) {
    const code = grpcStatusCodeOf(error);

    if (code === status.NOT_FOUND || code === status.PERMISSION_DENIED) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: notFoundMessage,
      });
    }

    logger.error(
      `Could not validate ${subject} against auth-service: ${formatErrorMsg(error)}`,
    );
    throw new RpcException({
      code: status.UNAVAILABLE,
      message: 'Could not verify the request against the identity service',
    });
  }
}
