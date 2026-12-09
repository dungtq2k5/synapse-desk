import { of } from 'rxjs';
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
