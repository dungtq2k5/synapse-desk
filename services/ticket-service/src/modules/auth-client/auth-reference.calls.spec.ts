import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { MAX_ATTACHMENT_BYTES } from '@synapsedesk/contracts';
import type { CallerContext } from '@synapsedesk/contracts';
import { SortOrder, unpackCallerContext } from '@synapsedesk/grpc-proto';
import { AuthReferenceService } from './auth-reference.service';

/** What each lookup asks auth-service, and how a missing or failed answer reads. */
describe('AuthReferenceService: the lookups', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const build = (services: Record<string, unknown>) => {
    const service = new AuthReferenceService({
      getService: () => services,
    } as never);
    service.onModuleInit();
    return service;
  };
  const notFound = () =>
    throwError(() =>
      Object.assign(new Error('gone'), { code: status.NOT_FOUND }),
    );
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('**a user or department lookup asks for that id in the caller’s tenant**', async () => {
    const getUser = jest.fn<Observable<object>, [object, Metadata]>(() =>
      of({ id: 'x' }),
    );
    const getDepartment = jest.fn(() => of({ id: 'y' }));
    const service = build({ getUser, getDepartment });

    await service.assertUserExists('x', context);
    await service.assertDepartmentExists('y', context);

    expect(getUser).toHaveBeenCalledWith({ id: 'x' }, expect.anything());
    expect(getDepartment).toHaveBeenCalledWith({ id: 'y' }, expect.anything());
    expect(unpackCallerContext(getUser.mock.calls[0][1]).organizationId).toBe(
      'org-1',
    );
  });

  it('**a missing user or department is not in this workspace, by name**', async () => {
    const service = build({ getUser: notFound, getDepartment: notFound });

    await expect(service.assertUserExists('x', context)).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: "No user with id 'x' in this workspace",
      },
    });
    await expect(
      service.assertDepartmentExists('y', context),
    ).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: "No department with id 'y' in this workspace",
      },
    });
  });

  it('**lists the first 200 live departments for classification**', async () => {
    const listDepartments = jest.fn(() =>
      of({ items: [{ id: 'd-1', name: 'IT', extra: 1 }] }),
    );

    await expect(
      build({ listDepartments }).listDepartments(context),
    ).resolves.toEqual([{ id: 'd-1', name: 'IT' }]);
    expect(listDepartments).toHaveBeenCalledWith(
      {
        page: {
          page: 1,
          limit: 200,
          searchTerm: '',
          sortBy: '',
          sortOrder: SortOrder.SORT_ORDER_UNSPECIFIED,
        },
        includeDeleted: false,
      },
      expect.anything(),
    );
  });

  it('**a failed department list classifies without departments, and logs an error naming the tenant**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    await expect(
      build({
        listDepartments: () => throwError(() => new Error('down')),
      }).listDepartments(context),
    ).resolves.toEqual([]);
    expect(error).toHaveBeenCalledWith(
      'Could not list departments for classification in organization org-1: down!',
    );
  });

  it('**a first read of the limits that fails is refused, and logged**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    await expect(
      build({
        getCurrentOrganization: () => throwError(() => new Error('down')),
      }).getAttachmentLimits(context),
    ).rejects.toMatchObject({
      error: {
        code: status.UNAVAILABLE,
        message: 'Could not verify the attachment limits',
      },
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not read the attachment limits: down'),
    );
  });

  it('**cached limits are served until their expiry, and read again at it**', async () => {
    // ATTACHMENT_LIMIT_TTL_MS in the service.
    const TTL = 30_000;
    jest.useFakeTimers({ now: new Date('2026-03-01T00:00:00Z') });
    const getCurrentOrganization = jest.fn(() =>
      of({ maxAttachmentBytes: MAX_ATTACHMENT_BYTES }),
    );
    const service = build({ getCurrentOrganization });

    await service.getAttachmentLimits(context);
    jest.advanceTimersByTime(TTL - 1);
    await service.getAttachmentLimits(context);
    expect(getCurrentOrganization).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    await service.getAttachmentLimits(context);
    expect(getCurrentOrganization).toHaveBeenCalledTimes(2);
  });

  it('**an unreachable lookup is refused as unverified, naming what it checked in the log**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const down = () => throwError(() => new Error('down'));
    const service = build({ getUser: down, getDepartment: down });

    for (const call of [
      () => service.assertUserExists('x', context),
      () => service.assertDepartmentExists('y', context),
    ]) {
      await expect(call()).rejects.toMatchObject({
        error: {
          code: status.UNAVAILABLE,
          message: 'Could not verify the request against the identity service',
        },
      });
    }
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not validate user x'),
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not validate department y'),
    );
  });

  it('reads the analytics window and the tenants’ time zones from the organization service', async () => {
    const service = build({
      getCurrentOrganization: () => of({ maxAnalyticsRangeDays: 90 }),
      listOrganizationTimezones: () =>
        of({
          items: [{ organizationId: 'org-1', timezone: 'Asia/Ho_Chi_Minh' }],
        }),
    });

    await expect(service.getAnalyticsRangeDays(context)).resolves.toBe(90);
    await expect(service.listOrganizationTimezones(['org-1'])).resolves.toEqual(
      new Map([['org-1', 'Asia/Ho_Chi_Minh']]),
    );
  });
});
