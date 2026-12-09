import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import {
  ORGANIZATION_PATTERNS,
  type OrganizationStatusChangedEvent,
  OrgStatus,
  asMember,
} from '@synapsedesk/contracts';
import { formatErrorMsg, NATS_CLIENT } from '@synapsedesk/nest-common';

/**
 * Publishes `organization.status_changed` after a write to an organization's
 * status or `deleted_at` has committed.
 *
 * Every gateway replica hears it: each invalidates its cached status and, when
 * the new state refuses reads, closes its sockets in the organization's room.
 * Fire-and-forget: a failed emit is logged, never thrown, because the write it
 * reports has already happened. The gateway that served the request also
 * invalidates itself, so a lost event costs the other replicas' open sockets
 * until their next handshake.
 *
 * @example statusPublisher.publish({ id, status, deletedAt })
 */
@Injectable()
export class OrganizationStatusPublisher {
  private readonly logger = new Logger(OrganizationStatusPublisher.name);

  constructor(@Inject(NATS_CLIENT) private readonly nats: ClientProxy) {}

  publish(organization: {
    id: string;
    status: string;
    deletedAt: Date | null;
  }): void {
    const event: OrganizationStatusChangedEvent = {
      pattern: ORGANIZATION_PATTERNS.statusChanged,
      organizationId: organization.id,
      // The column is a plain VARCHAR, so Prisma reads it as `string`; a
      // value this build doesn't know is an error, not an event.
      status: asMember(
        Object.values(OrgStatus),
        organization.status,
        'organization status',
      ),
      deleted: organization.deletedAt !== null,
      occurredAt: new Date().toISOString(),
    };

    // `.subscribe()`: `emit()` is cold, and publishes nothing without it.
    this.nats.emit(ORGANIZATION_PATTERNS.statusChanged, event).subscribe({
      error: (error: unknown) =>
        this.logger.error(
          `Failed to publish status_changed for ${organization.id}: ${formatErrorMsg(error)}`,
        ),
    });
  }
}
