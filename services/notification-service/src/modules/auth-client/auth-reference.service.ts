import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import {
  UserProjection,
  AUTH_GRPC_CLIENT,
  GRPC_DEADLINE_MS,
  USER_SERVICE_NAME,
  UserServiceClient,
  packRequestContext,
} from '@synapsedesk/grpc-proto';
import { systemContext, type PermissionCode } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import {
  NotificationRecipient,
  toNotificationRecipient,
} from './auth-reference.mapper';

/**
 * Resolves an AUDIENCE from a permission code.
 *
 * The producer of an in-app notification names a permission — "whoever can act
 * on this" — because it cannot know who that is in a given tenant. auth-service
 * owns roles and permissions, so it answers; doing the join here would mean
 * duplicating it in every service that ever notifies anyone.
 */
@Injectable()
export class AuthReferenceService implements OnModuleInit {
  private userService!: UserServiceClient;

  constructor(@Inject(AUTH_GRPC_CLIENT) private readonly client: ClientGrpc) {}

  onModuleInit(): void {
    this.userService =
      this.client.getService<UserServiceClient>(USER_SERVICE_NAME);
  }

  /**
   * The recipients, or a throw when auth-service cannot be reached.
   *
   * Never an empty audience on failure: that would drop the notification as
   * if nobody held the permission. Both callers handle the throw. Under the
   * JetStream `PullConsumerRunner` (`notifications.controller`) it is a retry:
   * the message is redelivered on the backoff and parked in its DLQ, logged as
   * an error, once the budget is spent. The core-NATS ticket consumer has no
   * redelivery and catches it at its boundary, logging the loss as an error.
   */
  async listPermissionHolders(
    organizationId: string,
    permissionCode: PermissionCode,
    departmentId?: string,
  ): Promise<NotificationRecipient[]> {
    try {
      const response = await firstValueFrom(
        this.userService
          .listPermissionHolders(
            { organizationId, permissionCode, departmentId },
            // A job for this tenant: auth refuses anyone else.
            packRequestContext(systemContext(organizationId)),
          )
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return response.items.map(toNotificationRecipient);
    } catch (error) {
      throw new Error(
        `Could not resolve '${permissionCode}' holders for ${organizationId}: ${formatErrorMsg(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Addresses for recipients the producer ALREADY NAMED.
   *
   * The distinction matters: this decides nothing about who should be
   * notified. A ticket event knows its assignee, and asking "who holds
   * `ticket.read`?" instead would notify every agent in the tenant that one of
   * them got a ticket.
   *
   * Throws on failure, as above, and for the same reason.
   */
  async listUsersByIds(
    organizationId: string,
    userIds: string[],
  ): Promise<NotificationRecipient[]> {
    try {
      const response = await firstValueFrom(
        this.userService
          .listUsersByIds(
            {
              organizationId,
              userIds,
              // **The notification audience, unchanged**. `false`
              // keeps "a notification to a deactivated account is a row nobody
              // reads" true now that the flag exists for the GraphQL loader,
              // which wants the opposite answer.
              includeInactive: false,
              projection: UserProjection.USER_PROJECTION_NOTIFICATION,
            },
            packRequestContext(systemContext(organizationId)),
          )
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return response.items.map(toNotificationRecipient);
    } catch (error) {
      throw new Error(
        `Could not resolve ${userIds.length} recipient(s) for ${organizationId}: ${formatErrorMsg(error)}`,
        { cause: error },
      );
    }
  }
}
