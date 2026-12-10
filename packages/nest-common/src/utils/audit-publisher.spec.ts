import type { ConfigService } from '@nestjs/config';
import {
  AuditAction,
  AuditResourceType,
  type CallerContext,
} from '@synapsedesk/contracts';
import type { JetStreamPublisher } from '../jetstream/jetstream.module';
import { AuditPublisher } from './audit-publisher';

/**
 * The tenant an audit event is filed under. The audit log is tenant data: a
 * row stamped with the wrong organization shows in another tenant's trail.
 */
describe('AuditPublisher: the organization an event is filed under', () => {
  const caller = (organizationId: string | null): CallerContext => ({
    ip: '127.0.0.1',
    userAgent: 'jest',
    sub: 'u-actor',
    organizationId,
    isSuperAdmin: organizationId === null,
    departmentIds: [],
    permissionCodes: [],
    isEmailVerified: true,
  });
  const published = () => {
    const publish = jest.fn();
    const audit = new AuditPublisher(
      { publish } as unknown as JetStreamPublisher,
      { get: () => false } as unknown as ConfigService,
    );
    const organizationOf = () => publish.mock.calls[0][1].organizationId;
    return { audit, organizationOf };
  };
  const event = {
    action: AuditAction.USER_CREATED,
    resourceType: AuditResourceType.USER,
    resourceId: 'u1',
  };

  it("files a tenant caller's act under the caller's own organization", () => {
    const { audit, organizationOf } = published();
    audit.record(caller('org-a'), event);
    expect(organizationOf()).toBe('org-a');
  });

  it('files it under the organization the event names, when it names one', () => {
    const { audit, organizationOf } = published();
    audit.record(caller('org-a'), {
      ...event,
      organizationId: 'org-b',
    });
    expect(organizationOf()).toBe('org-b');
  });

  it('files an event naming no organization (null) under none, even from a tenant caller', () => {
    // The case `??` would get wrong: null is the platform's, not "unset".
    const { audit, organizationOf } = published();
    audit.record(caller('org-a'), {
      ...event,
      organizationId: null,
    });
    expect(organizationOf()).toBeNull();
  });

  it("files a Super Admin's platform act under no organization", () => {
    const { audit, organizationOf } = published();
    audit.record(caller(null), {
      ...event,
      action: AuditAction.PLATFORM_ORGANIZATION_CREATED,
      resourceType: AuditResourceType.ORGANIZATION,
      organizationId: null,
    });
    expect(organizationOf()).toBeNull();
  });
});
