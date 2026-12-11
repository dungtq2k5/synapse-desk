import {
  DevicePlatform,
  NotificationPriority,
  NotificationResourceType,
  NotificationType,
} from '@synapsedesk/grpc-proto';
import type { Notification } from '../../generated/prisma/client';
import { toDeviceTokenResponse, toNotificationResponse } from './feed.mapper';

const at = (iso: string) => ({ seconds: Date.parse(iso) / 1000, nanos: 0 });

describe('the feed mappers', () => {
  const row = {
    id: 'n1',
    organizationId: 'o1',
    recipientId: 'u1',
    type: 'ticket.assigned',
    priority: 'HIGH',
    title: 'Assigned',
    body: 'Body',
    data: { ticketNumber: 7 },
    actionUrl: '/tickets/7',
    actorId: 'a1',
    resourceType: 'TICKET',
    resourceId: 't7',
    groupKey: 'g1',
    groupCount: 3,
    readAt: new Date('2026-12-02T00:00:00Z'),
    archivedAt: new Date('2026-12-03T00:00:00Z'),
    createdAt: new Date('2026-12-01T00:00:00Z'),
  } as unknown as Notification;

  it('**carries every field of a notification**, its strings crossing to the enums', () => {
    expect(toNotificationResponse(row)).toEqual({
      id: 'n1',
      organizationId: 'o1',
      type: NotificationType.NOTIFICATION_TYPE_TICKET_ASSIGNED,
      priority: NotificationPriority.NOTIFICATION_PRIORITY_HIGH,
      title: 'Assigned',
      body: 'Body',
      data: '{"ticketNumber":7}',
      actionUrl: '/tickets/7',
      actorId: 'a1',
      resourceType: NotificationResourceType.NOTIFICATION_RESOURCE_TYPE_TICKET,
      resourceId: 't7',
      groupKey: 'g1',
      groupCount: 3,
      readAt: at('2026-12-02T00:00:00Z'),
      archivedAt: at('2026-12-03T00:00:00Z'),
      createdAt: at('2026-12-01T00:00:00Z'),
    });
  });

  it('**leaves absent optionals absent, never empty**, and data as an empty object', () => {
    const bare = toNotificationResponse({
      ...row,
      body: null,
      data: null,
      actionUrl: null,
      actorId: null,
      resourceId: null,
      groupKey: null,
      readAt: null,
      archivedAt: null,
    });

    expect(bare).toMatchObject({ data: '{}' });
    for (const field of [
      'body',
      'actionUrl',
      'actorId',
      'resourceId',
      'groupKey',
      'readAt',
      'archivedAt',
    ]) {
      expect(bare[field as keyof typeof bare]).toBeUndefined();
    }
  });

  it('maps a device, with no name as no name', () => {
    expect(
      toDeviceTokenResponse({
        id: 'd1',
        platform: 'ANDROID',
        deviceName: null,
        lastUsedAt: null,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      }),
    ).toEqual({
      id: 'd1',
      platform: DevicePlatform.DEVICE_PLATFORM_ANDROID,
      deviceName: undefined,
      lastUsedAt: undefined,
      createdAt: at('2026-12-01T00:00:00Z'),
    });
    expect(
      toDeviceTokenResponse({
        id: 'd1',
        platform: 'ANDROID',
        deviceName: 'Pixel',
        lastUsedAt: new Date('2026-12-02T00:00:00Z'),
        createdAt: new Date('2026-12-01T00:00:00Z'),
      }),
    ).toMatchObject({
      deviceName: 'Pixel',
      lastUsedAt: at('2026-12-02T00:00:00Z'),
    });
  });
});
