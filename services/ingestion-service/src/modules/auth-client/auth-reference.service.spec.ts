import { Logger } from '@nestjs/common';
import { of, throwError, type Observable } from 'rxjs';
import { DEFAULT_AI_MODEL_TIER } from '@synapsedesk/contracts';
import { AiModelTier as ProtoAiModelTier } from '@synapsedesk/grpc-proto';
import { callerContext } from '@synapsedesk/testing/context';
import { AuthReferenceService } from './auth-reference.service';

describe('AuthReferenceService.getAiModelTier', () => {
  const serviceAnswering = (aiModelTier: ProtoAiModelTier) => {
    const service = new AuthReferenceService({
      getService: () => ({
        getCurrentOrganization: () => of({ aiModelTier }),
      }),
    } as never);
    service.onModuleInit();
    return service;
  };

  it("14. degrades a tier this build doesn't know to the cheap one", async () => {
    // A tier written by a newer deployment arrives as UNRECOGNIZED. Answering
    // it would hand the pricing table a model name of `undefined`, which
    // throws on a user's question.
    await expect(
      serviceAnswering(ProtoAiModelTier.UNRECOGNIZED).getAiModelTier(
        callerContext(),
      ),
    ).resolves.toBe(DEFAULT_AI_MODEL_TIER);
  });

  it('answers a known tier as itself', async () => {
    await expect(
      serviceAnswering(ProtoAiModelTier.AI_MODEL_TIER_QUALITY).getAiModelTier(
        callerContext(),
      ),
    ).resolves.toBe('QUALITY');
  });
});

describe('AuthReferenceService.listOrganizationCycles', () => {
  const serviceAnswering = (answer: Observable<unknown>) => {
    const service = new AuthReferenceService({
      getService: () => ({ listOrganizationCycles: () => answer }),
    } as never);
    service.onModuleInit();
    return service;
  };
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('maps each tenant to its cycle start', async () => {
    const start = new Date('2026-03-01T00:00:00.000Z');
    await expect(
      serviceAnswering(
        of({
          items: [
            {
              organizationId: 'org-a',
              billingCycleStart: { seconds: start.getTime() / 1000, nanos: 0 },
            },
          ],
        }),
      ).listOrganizationCycles(['org-a']),
    ).resolves.toEqual({
      cycles: new Map([['org-a', start]]),
      deleted: new Set(),
    });
  });

  it('**a deleted tenant is in `deleted`, not `cycles`**, and needs no cycle', async () => {
    const start = new Date('2026-03-01T00:00:00.000Z');
    await expect(
      serviceAnswering(
        of({
          items: [
            {
              organizationId: 'org-a',
              deleted: false,
              billingCycleStart: { seconds: start.getTime() / 1000, nanos: 0 },
            },
            { organizationId: 'org-gone', deleted: true },
          ],
        }),
      ).listOrganizationCycles(['org-a', 'org-gone']),
    ).resolves.toEqual({
      cycles: new Map([['org-a', start]]),
      deleted: new Set(['org-gone']),
    });
  });

  it('**a failed call is UNAVAILABLE**, never an empty map that reconciles nobody as a success', async () => {
    await expect(
      serviceAnswering(
        throwError(() => Object.assign(new Error('auth down'), { code: 14 })),
      ).listOrganizationCycles(['org-a']),
    ).rejects.toMatchObject({
      error: {
        code: 14,
        message: 'Could not resolve the tenants’ billing cycles',
      },
    });
  });
});
