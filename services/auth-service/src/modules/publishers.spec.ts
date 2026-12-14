import { Logger } from '@nestjs/common';
import {
  NOTIFICATION_PATTERNS,
  ORGANIZATION_PATTERNS,
  OrgStatus,
} from '@synapsedesk/contracts';
import { of, throwError } from 'rxjs';
import { NotificationPublisher } from './notifications/notification-publisher.service';
import { OrganizationStatusPublisher } from './organizations/organization-status.publisher';

afterEach(() => jest.restoreAllMocks());

describe('OrganizationStatusPublisher', () => {
  it('**announces a tenant’s status and whether it is deleted, on its subject**', () => {
    const emit = jest.fn(() => of(undefined));
    const publisher = new OrganizationStatusPublisher({ emit } as never);

    publisher.publish({
      id: 'org-1',
      status: OrgStatus.FROZEN,
      deletedAt: null,
    });
    publisher.publish({
      id: 'org-2',
      status: OrgStatus.ACTIVE,
      deletedAt: new Date(),
    });

    expect(emit).toHaveBeenNthCalledWith(
      1,
      ORGANIZATION_PATTERNS.statusChanged,
      {
        pattern: ORGANIZATION_PATTERNS.statusChanged,
        organizationId: 'org-1',
        status: OrgStatus.FROZEN,
        deleted: false,
        occurredAt: expect.any(String),
      },
    );
    expect(emit).toHaveBeenNthCalledWith(
      2,
      ORGANIZATION_PATTERNS.statusChanged,
      expect.objectContaining({
        organizationId: 'org-2',
        deleted: true,
      }),
    );
  });

  it('**refuses a status that isn’t one**, and logs a failed publish naming the tenant', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const publisher = new OrganizationStatusPublisher({
      emit: () => throwError(() => new Error('nats down')),
    } as never);

    expect(() =>
      publisher.publish({ id: 'org-1', status: 'GONE', deletedAt: null }),
    ).toThrow('GONE');
    publisher.publish({
      id: 'org-1',
      status: OrgStatus.ACTIVE,
      deletedAt: null,
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to publish status_changed for org-1: nats down',
      ),
    );
  });
});

describe('NotificationPublisher', () => {
  it('**an email carries its own send id, which is also its message id**, so a redelivery dedupes', () => {
    const publish = jest.fn();
    const publisher = new NotificationPublisher({ publish } as never);
    const content = { template: 'welcome', to: 'a@b.com' };

    publisher.sendEmail(content as never);
    publisher.sendEmail(content as never);

    const [first, second] = publish.mock.calls;
    expect(first[0]).toBe(NOTIFICATION_PATTERNS.sendEmail);
    expect(first[1]).toEqual({ ...content, sendId: expect.any(String) });
    expect(first[2]).toBe(first[1].sendId);
    expect(second[2]).not.toBe(first[2]);
  });

  it('**an SMS goes on its subject with a fresh message id each time**', () => {
    const publish = jest.fn();
    const publisher = new NotificationPublisher({ publish } as never);
    const command = { template: 'otp', to: '+84123' };

    publisher.sendSms(command as never);
    publisher.sendSms(command as never);

    expect(publish.mock.calls[0].slice(0, 2)).toEqual([
      NOTIFICATION_PATTERNS.sendSms,
      command,
    ]);
    expect(publish.mock.calls[0][2]).toEqual(expect.any(String));
    expect(publish.mock.calls[1][2]).not.toBe(publish.mock.calls[0][2]);
  });
});
