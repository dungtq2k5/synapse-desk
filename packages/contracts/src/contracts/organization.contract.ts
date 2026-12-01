/**
 * @file An organization's lifecycle status changed: the one event every
 * gateway replica needs to hear about.
 *
 * Published by auth-service beside every write to an organization's status or
 * `deleted_at` (the platform, the tenant itself, billing). Core NATS with no
 * queue group, so each gateway replica receives it: each invalidates the cached
 * status and, when the new state refuses reads, closes its own sockets in the
 * organization's room. At-most-once: the next handshake re-checks.
 */

import type { OrgStatus } from '../configs/organization.config';

export const ORGANIZATION_PATTERNS = {
  statusChanged: 'organization.status_changed',
} as const;

export type OrganizationPattern =
  (typeof ORGANIZATION_PATTERNS)[keyof typeof ORGANIZATION_PATTERNS];

export type OrganizationStatusChangedEvent = {
  pattern: typeof ORGANIZATION_PATTERNS.statusChanged;
  organizationId: string;
  /** The status as written. */
  status: OrgStatus;
  /** Whether the organization is offboarded (`deleted_at` set). */
  deleted: boolean;
  /** ISO 8601, from the PUBLISHER's clock — the rule every contract here follows. */
  occurredAt: string;
};
