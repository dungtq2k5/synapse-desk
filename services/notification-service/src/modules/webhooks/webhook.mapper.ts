import {
  toProtoNotificationType,
  toProtoTimestamp,
  toProtoWebhookDeliveryStatus,
  toProtoWebhookDisabledCode,
  type WebhookDeliveryResponse,
  type WebhookEndpointResponse,
} from '@synapsedesk/grpc-proto';
import { Logger } from '@nestjs/common';
import {
  isNotificationType,
  type NotificationType,
} from '@synapsedesk/contracts';
import type {
  WebhookDelivery,
  WebhookEndpoint,
} from '../../generated/prisma/client';

const logger = new Logger('WebhookMapper');

/**
 * The endpoint, WITHOUT its secrets — structurally.
 *
 * The wire message has no secret field at all, so a listing cannot leak the
 * signing key by mapper mistake; the secret rides only the create/rotate
 * response, built at those two call sites.
 */
export function toWebhookEndpointResponse(
  row: WebhookEndpoint,
): WebhookEndpointResponse {
  return {
    id: row.id,
    url: row.url,
    // `?? undefined`, never `?? ''` — plan.mapper.ts's rule: an absent
    // description must not render as an empty one somebody typed.
    description: row.description ?? undefined,
    eventTypes: knownEventTypes(row).map(toProtoNotificationType),
    isActive: row.isActive,
    disabledReason: row.disabledReason ?? undefined,
    disabledCode: toProtoWebhookDisabledCode(row.disabledCode),
    consecutiveFailures: row.consecutiveFailures,
    createdAt: toProtoTimestamp(row.createdAt),
    updatedAt: toProtoTimestamp(row.updatedAt),
  };
}

/**
 * The event types this build knows. A retired one is left out and logged as an
 * error naming the endpoint and the value; the endpoint itself stays, so its
 * owner can still edit or delete it.
 */
function knownEventTypes(row: WebhookEndpoint): NotificationType[] {
  return row.eventTypes.filter((type): type is NotificationType => {
    if (isNotificationType(type)) return true;
    logger.error(
      `Left out event type "${type}" of webhook endpoint ${row.id}: this version doesn't know it`,
    );
    return false;
  });
}

export function toWebhookDeliveryResponse(
  row: WebhookDelivery,
): WebhookDeliveryResponse {
  return {
    id: row.id,
    eventId: row.eventId,
    eventType: row.eventType,
    // A `VarChar` column: a status this build doesn't know throws, naming it,
    // and the list leaves the row out.
    status: toProtoWebhookDeliveryStatus(row.status),
    attempts: row.attempts,
    responseStatus: row.responseStatus ?? undefined,
    lastError: row.lastError ?? undefined,
    occurredAt: toProtoTimestamp(row.occurredAt),
    deliveredAt: row.deliveredAt
      ? toProtoTimestamp(row.deliveredAt)
      : undefined,
  };
}
