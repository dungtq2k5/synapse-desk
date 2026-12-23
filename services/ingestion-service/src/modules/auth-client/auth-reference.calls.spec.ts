import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import type { CallerContext } from '@synapsedesk/contracts';
import {
  AiModelTier as ProtoAiModelTier,
  unpackCallerContext,
} from '@synapsedesk/grpc-proto';
import { AuthReferenceService } from './auth-reference.service';

/** What each lookup asks auth-service, and how a failed one reads. */
describe('AuthReferenceService (ingestion): the lookups', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const build = (services: Record<string, unknown>) => {
    const service = new AuthReferenceService({
      getService: () => services,
    } as never);
    service.onModuleInit();
    return service;
  };
  const down = () => throwError(() => new Error('down'));
  afterEach(() => jest.restoreAllMocks());

  it('**checks each distinct department once, in the caller’s tenant**', async () => {
    const getDepartment = jest.fn<Observable<object>, [object, Metadata]>(() =>
      of({}),
    );

    await build({ getDepartment }).assertDepartmentsExist(
      ['d-1', 'd-2', 'd-1'],
      context,
    );

    expect(getDepartment.mock.calls.map(([request]) => request)).toEqual([
      { id: 'd-1' },
      { id: 'd-2' },
    ]);
    expect(
      unpackCallerContext(getDepartment.mock.calls[0][1]).organizationId,
    ).toBe('org-1');
  });

  it('**a missing department is not in this workspace, by name**', async () => {
    const getDepartment = () =>
      throwError(() =>
        Object.assign(new Error('gone'), { code: status.NOT_FOUND }),
      );

    await expect(
      build({ getDepartment }).assertDepartmentsExist(['d-9'], context),
    ).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: "No department with id 'd-9' in this workspace",
      },
    });
  });

  it('**reads the storage limit**, and refuses as unverified when it can’t, logged', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    await expect(
      build({
        getCurrentOrganization: () => of({ maxStorageBytes: 5000 }),
      }).getStorageLimitBytes(context),
    ).resolves.toBe(5000);
    await expect(
      build({ getCurrentOrganization: down }).getStorageLimitBytes(context),
    ).rejects.toMatchObject({
      error: {
        code: status.UNAVAILABLE,
        message: 'Could not verify the storage quota',
      },
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not read the storage entitlement: down'),
    );
  });

  it.each([
    [
      'getDocumentCountLimit',
      'Could not verify the document count limit',
      'Could not read the document count limit: down',
    ],
    [
      'getDocumentSizeLimitBytes',
      'Could not verify the document size limit',
      'Could not read the document size limit: down',
    ],
  ] as const)(
    '**%s refuses as unverified when it can’t read**, logged',
    async (method, message, logged) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});

      await expect(
        build({ getCurrentOrganization: down })[method](context),
      ).rejects.toMatchObject({
        error: { code: status.UNAVAILABLE, message },
      });
      expect(error).toHaveBeenCalledWith(expect.stringContaining(logged));
    },
  );

  it.each([
    [ProtoAiModelTier.AI_MODEL_TIER_QUALITY, 'QUALITY'],
    [ProtoAiModelTier.AI_MODEL_TIER_FAST, 'FAST'],
    [ProtoAiModelTier.AI_MODEL_TIER_UNSPECIFIED, null],
    [ProtoAiModelTier.UNRECOGNIZED, null],
  ])(
    '**reads the AI allowance, its cycle start and tier %s**',
    async (sent, aiModelTier) => {
      const getOrganizationEntitlements = () =>
        of({
          monthlyAiTokenBudget: 7_000_000,
          billingCycleStart: { seconds: 1772323200, nanos: 0 },
          aiModelTier: sent,
        });

      await expect(
        build({ getOrganizationEntitlements }).getAiEntitlement(context),
      ).resolves.toEqual({
        budgetMicros: 7_000_000n,
        billingCycleStart: new Date('2026-03-01T00:00:00Z'),
        aiModelTier,
      });
    },
  );

  it('**an AI allowance that can’t be read, or has no cycle start, is unverified**, logged', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const refusal = {
      error: {
        code: status.UNAVAILABLE,
        message: 'Could not verify the AI allowance',
      },
    };

    await expect(
      build({ getOrganizationEntitlements: down }).getAiEntitlement(context),
    ).rejects.toMatchObject(refusal);
    await expect(
      build({
        getOrganizationEntitlements: () => of({ monthlyAiTokenBudget: 1 }),
      }).getAiEntitlement(context),
    ).rejects.toMatchObject(refusal);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not read the AI entitlement'),
    );
  });

  it('**an unreadable tier falls back to the default, logged as an error naming the tenant**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    await expect(
      build({ getCurrentOrganization: down }).getAiModelTier(context),
    ).resolves.toBe('FAST');
    expect(error).toHaveBeenCalledWith(
      'Could not read the AI tier for organization org-1; falling back to FAST: down!',
    );
  });

  it('reads the analytics window and the tenants’ time zones', async () => {
    const service = build({
      getCurrentOrganization: () => of({ maxAnalyticsRangeDays: 90 }),
      listOrganizationTimezones: () =>
        of({ items: [{ organizationId: 'org-1', timezone: 'UTC' }] }),
    });

    await expect(service.getAnalyticsRangeDays(context)).resolves.toBe(90);
    await expect(service.listOrganizationTimezones(['org-1'])).resolves.toEqual(
      new Map([['org-1', 'UTC']]),
    );
  });

  it('**billing cycles: none asked for asks nothing; a failure names how many tenants**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const listOrganizationCycles = jest.fn(down);
    const service = build({ listOrganizationCycles });

    await expect(service.listOrganizationCycles([])).resolves.toEqual({
      cycles: new Map(),
      deleted: new Set(),
    });
    expect(listOrganizationCycles).not.toHaveBeenCalled();

    await expect(
      service.listOrganizationCycles(['a', 'b']),
    ).rejects.toMatchObject({
      error: {
        code: status.UNAVAILABLE,
        message: 'Could not resolve the tenants’ billing cycles',
      },
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Could not resolve billing cycles for 2 tenant(s): down',
      ),
    );
  });
});
