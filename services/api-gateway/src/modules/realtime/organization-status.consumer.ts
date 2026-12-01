import { Controller, Logger } from '@nestjs/common';
import { EventPattern, Payload } from '@nestjs/microservices';
import {
  ORGANIZATION_PATTERNS,
  type OrganizationStatusChangedEvent,
} from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { OrganizationStatusService } from '../../common/organization-status/organization-status.service';
import { RealtimeGateway } from './realtime.gateway';

/**
 * `organization.status_changed`, on every replica (core NATS, no queue group):
 * the cached status is invalidated, and when the new status refuses reads
 * (frozen, or closed) this replica's sockets in the organization's room are
 * told why and closed.
 *
 * The invalidation is shared state (a generation in Redis), so every replica
 * doing it is redundant and harmless; the gateway that served a platform or
 * tenant write has already done it. The sockets are per replica, which is why
 * every replica hears the event.
 */
@Controller()
export class OrganizationStatusConsumer {
  private readonly logger = new Logger(OrganizationStatusConsumer.name);

  constructor(
    private readonly statuses: OrganizationStatusService,
    private readonly gateway: RealtimeGateway,
  ) {}

  @EventPattern(ORGANIZATION_PATTERNS.statusChanged)
  async statusChanged(
    @Payload() event: OrganizationStatusChangedEvent,
  ): Promise<void> {
    try {
      await this.statuses.invalidate(event.organizationId);
      this.gateway.closeOrganization(event.organizationId, {
        status: event.status,
        deleted: event.deleted,
      });
    } catch (error) {
      this.logger.error(
        `organization.status_changed for ${event.organizationId} failed: ${formatErrorMsg(error)}`,
      );
    }
  }
}
