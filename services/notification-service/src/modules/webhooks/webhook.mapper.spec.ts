import {
  NotificationType,
  WebhookDeliveryStatus,
  WebhookDisabledCode,
} from '@synapsedesk/grpc-proto';
import type {
  WebhookDelivery,
  WebhookEndpoint,
} from '../../generated/prisma/client';
import {
  toWebhookDeliveryResponse,
  toWebhookEndpointResponse,
} from './webhook.mapper';

const at = (iso: string) => ({ seconds: Date.parse(iso) / 1000, nanos: 0 });

describe('the webhook mappers', () => {
  const endpoint = {
    id: 'e1',
    url: 'https://hooks.example.test/in',
    description: 'CRM',
    eventTypes: ['ticket.assigned'],
    isActive: false,
    disabledReason: 'Failed 20 times in a row',
    disabledCode: 'CONSECUTIVE_FAILURES',
    consecutiveFailures: 20,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-02T00:00:00Z'),
  } as unknown as WebhookEndpoint;

  it('**carries every field of an endpoint**', () => {
    expect(toWebhookEndpointResponse(endpoint)).toEqual({
      id: 'e1',
      url: 'https://hooks.example.test/in',
      description: 'CRM',
      eventTypes: [NotificationType.NOTIFICATION_TYPE_TICKET_ASSIGNED],
      isActive: false,
      disabledReason: 'Failed 20 times in a row',
      disabledCode:
        WebhookDisabledCode.WEBHOOK_DISABLED_CODE_CONSECUTIVE_FAILURES,
      consecutiveFailures: 20,
      createdAt: at('2026-12-01T00:00:00Z'),
      updatedAt: at('2026-12-02T00:00:00Z'),
    });
  });

  it('leaves an absent description and reason absent, never empty', () => {
    const bare = toWebhookEndpointResponse({
      ...endpoint,
      description: null,
      disabledReason: null,
    });

    expect(bare.description).toBeUndefined();
    expect(bare.disabledReason).toBeUndefined();
  });

  it('**carries every field of a delivery**, and an undelivered one has no delivery time', () => {
    const delivery = {
      id: 'w1',
      eventId: 'ev1',
      eventType: 'ticket.assigned',
      status: 'DELIVERED',
      attempts: 2,
      responseStatus: 204,
      lastError: 'timeout',
      occurredAt: new Date('2026-12-01T00:00:00Z'),
      deliveredAt: new Date('2026-12-01T00:01:00Z'),
    } as unknown as WebhookDelivery;

    expect(toWebhookDeliveryResponse(delivery)).toEqual({
      id: 'w1',
      eventId: 'ev1',
      eventType: 'ticket.assigned',
      status: WebhookDeliveryStatus.WEBHOOK_DELIVERY_STATUS_DELIVERED,
      attempts: 2,
      responseStatus: 204,
      lastError: 'timeout',
      occurredAt: at('2026-12-01T00:00:00Z'),
      deliveredAt: at('2026-12-01T00:01:00Z'),
    });
    expect(
      toWebhookDeliveryResponse({
        ...delivery,
        responseStatus: null,
        lastError: null,
        deliveredAt: null,
      }),
    ).toMatchObject({
      responseStatus: undefined,
      lastError: undefined,
      deliveredAt: undefined,
    });
  });
});
