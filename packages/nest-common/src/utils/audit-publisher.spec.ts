import { Logger } from '@nestjs/common';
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

  it("records the caller as the actor, and the caller's address and agent as the origin", () => {
    const publish = jest.fn();
    new AuditPublisher(
      { publish } as unknown as JetStreamPublisher,
      { get: () => false } as unknown as ConfigService,
    ).record(caller('org-a'), event);

    expect(publish.mock.calls[0][1]).toMatchObject({
      userId: 'u-actor',
      origin: { ip: '127.0.0.1', userAgent: 'jest' },
    });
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

describe('AuditPublisher: the other entry points', () => {
  const build = (logToConsole?: boolean) => {
    const publish = jest.fn();
    const audit = new AuditPublisher(
      { publish } as unknown as JetStreamPublisher,
      {
        get: (_key: string, fallback: boolean) => logToConsole ?? fallback,
      } as unknown as ConfigService,
    );
    return { audit, publish, command: () => publish.mock.calls[0][1] };
  };
  const superAdmin: CallerContext = {
    ip: '10.0.0.1',
    userAgent: 'jest',
    sub: 'u-admin',
    organizationId: null,
    isSuperAdmin: true,
    departmentIds: [],
    permissionCodes: [],
    isEmailVerified: true,
  };

  it('**a run by hand is PLATFORM_JOB_RUN, filed under no organization**', () => {
    const { audit, command } = build(false);
    audit.recordJobRun(superAdmin, {
      jobName: 'analytics-daily',
      reason: 'Fix',
      tenants: 3,
      rows: 90,
    });

    expect(command()).toMatchObject({
      action: AuditAction.PLATFORM_JOB_RUN,
      resourceType: AuditResourceType.JOB,
      resourceId: null,
      organizationId: null,
      userId: 'u-admin',
      metadata: {
        jobName: 'analytics-daily',
        reason: 'Fix',
        tenants: 3,
        rows: 90,
      },
    });
    expect(Object.keys(command().metadata).sort()).toEqual([
      'jobName',
      'reason',
      'rows',
      'tenants',
    ]);
  });

  it('**a run over a range is PLATFORM_JOB_BACKFILLED and records the range and the tenant**', () => {
    const { audit, command } = build(false);
    audit.recordJobRun(superAdmin, {
      jobName: 'analytics-daily',
      reason: 'Backfill',
      from: '2026-03-01',
      to: '2026-03-31',
      organizationId: 'org-a',
      tenants: 1,
      rows: 31,
    });

    expect(command().action).toBe(AuditAction.PLATFORM_JOB_BACKFILLED);
    expect(command().organizationId).toBeNull();
    expect(command().metadata).toEqual({
      jobName: 'analytics-daily',
      reason: 'Backfill',
      from: '2026-03-01',
      to: '2026-03-31',
      organizationId: 'org-a',
      tenants: 1,
      rows: 31,
    });
  });

  it('a range with only one end is a plain run, not a backfill', () => {
    for (const half of [{ from: '2026-03-01' }, { to: '2026-03-31' }]) {
      const { audit, command } = build(false);
      audit.recordJobRun(superAdmin, {
        jobName: 'analytics-daily',
        reason: 'Fix',
        tenants: 1,
        rows: 1,
        ...half,
      });
      expect(command().action).toBe(AuditAction.PLATFORM_JOB_RUN);
      expect(command().metadata).not.toHaveProperty('from');
      expect(command().metadata).not.toHaveProperty('to');
    }
  });

  it('**a system act has no user, and names the service rather than an address**', () => {
    const { audit, publish, command } = build(false);
    audit.recordSystem({
      action: AuditAction.USER_CREATED,
      resourceType: AuditResourceType.USER,
      resourceId: 'u1',
      organizationId: 'org-a',
      origin: 'auth-service/scheduler',
      metadata: { reason: 'unlock' },
    });

    expect(command()).toMatchObject({
      action: AuditAction.USER_CREATED,
      organizationId: 'org-a',
      userId: null,
      origin: { ip: 'system', userAgent: 'auth-service/scheduler' },
      resourceType: AuditResourceType.USER,
      resourceId: 'u1',
      metadata: { reason: 'unlock' },
    });
    expect(typeof command().eventId).toBe('string');
    // The event id is the stream's message id.
    expect(publish.mock.calls[0][2]).toBe(command().eventId);
  });

  it('**mirrors each event to the log by default**, as one JSON field, and not when turned off', () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    try {
      const on = build();
      on.audit.recordSystem({
        action: AuditAction.USER_CREATED,
        resourceType: AuditResourceType.USER,
        resourceId: 'u1',
        organizationId: null,
        origin: 'job',
      });
      expect(log).toHaveBeenCalledWith(JSON.stringify(on.command()));

      log.mockClear();
      build(false).audit.recordSystem({
        action: AuditAction.USER_CREATED,
        resourceType: AuditResourceType.USER,
        resourceId: 'u1',
        organizationId: null,
        origin: 'job',
      });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
