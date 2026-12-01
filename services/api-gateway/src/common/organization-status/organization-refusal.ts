import { ForbiddenException } from '@nestjs/common';
import {
  ORG_STATUS_ACCESS,
  OrgAccess,
  OrgStatus,
} from '@synapsedesk/contracts';
import { withDetails } from '../filters/client-safe-message';
import type { OrganizationState } from './organization-status.service';

/**
 * The refusal a tenant in `state` gets for a call of `kind`, or `null` when
 * the call may go ahead. One decision and one wording for every transport:
 * the HTTP and GraphQL gate (`OrganizationStatusInterceptor`) and the socket
 * writes (`RealtimeGateway`).
 *
 * The status rides as `details`, so a client tells this 403 from a permission
 * one without reading the sentence.
 *
 * @example organizationRefusal({ status: OrgStatus.FROZEN, deleted: false }, OrgAccess.WRITE) // 403, details { organizationStatus: 'FROZEN' }
 */
export function organizationRefusal(
  state: OrganizationState,
  kind: OrgAccess,
): ForbiddenException | null {
  if (state.deleted) {
    return new ForbiddenException(
      'This workspace has been closed. Contact support if this is unexpected.',
    );
  }

  const allowed = ORG_STATUS_ACCESS[state.status] ?? [];
  if (allowed.includes(kind)) return null;

  return withDetails(new ForbiddenException(explain(state.status)), {
    organizationStatus: state.status,
  });
}

/** Says which state the tenant is in and what to do about it. */
function explain(status: OrgStatus): string {
  switch (status) {
    case OrgStatus.SUSPENDED_PAST_DUE:
      return 'This workspace is suspended for non-payment. It is read-only until billing is settled.';
    case OrgStatus.FROZEN:
      return 'This workspace is frozen. Contact support to restore access.';
    case OrgStatus.PENDING_ONBOARDING:
      return 'This workspace has not finished onboarding yet.';
    default:
      return 'This workspace cannot perform that action in its current state.';
  }
}
