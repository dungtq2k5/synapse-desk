import { AI_PROVIDERS } from './ai-models.config';
import { estimateCostMicros, MODEL_PRICING } from './ai-pricing.config';
import { AI_MODEL_TIERS, MODELS_BY_PROVIDER } from './ai-settings.config';

/**
 * The AI tier, tested on the tables that define it. That ticket-service names
 * no model is `packages/repo-guards`' `ai-tier.spec.ts`, which reads its source.
 */
describe('The AI tier (unit)', () => {
  describe('what makes it safe to sell', () => {
    it.each(AI_PROVIDERS)(
      '1. Prices QUALITY above FAST on %s, so the CAP keeps meaning what it meant',
      (provider) => {
        // Under TOKEN budgeting, a premium tenant consumes the same token count
        // for several times the money and the budget stops protecting margin.
        // Cost metering (RDM §1.14) is what closed that door before it cost
        // anything, and it is the only reason the tier is sellable at all.
        const byTier = MODELS_BY_PROVIDER[provider].generationModelByTier;
        const fast = MODEL_PRICING[byTier.FAST];
        const quality = MODEL_PRICING[byTier.QUALITY];

        expect(quality.promptMicrosPerMillion).toBeGreaterThan(
          fast.promptMicrosPerMillion,
        );
        expect(quality.completionMicrosPerMillion).toBeGreaterThan(
          fast.completionMicrosPerMillion,
        );
      },
    );

    it.each(AI_PROVIDERS)(
      '2. Charges MORE for identical token counts on the premium tier (%s)',
      (provider) => {
        // The commercial consequence in one line: same usage, more money, so a
        // QUALITY tenant reaches the cap sooner.
        const byTier = MODELS_BY_PROVIDER[provider].generationModelByTier;
        const fast = estimateCostMicros(byTier.FAST, 1_000, 200);
        const quality = estimateCostMicros(byTier.QUALITY, 1_000, 200);

        expect(quality).toBeGreaterThan(fast);
      },
    );
  });

  describe('the tier vocabulary', () => {
    // The plan catalog is a TABLE now (`subscription_plans`), so these can no
    // longer be asserted against a constant. Phrasing them on the TIER
    // vocabulary is stronger anyway: it holds for every plan anyone will ever
    // create, not for the three that happened to be hardcoded.
    it('3. Maps every tier to a generation model', () => {
      // A tier with no model is a plan somebody can buy and nothing can serve.
      for (const provider of AI_PROVIDERS) {
        for (const tier of AI_MODEL_TIERS) {
          expect(
            MODELS_BY_PROVIDER[provider].generationModelByTier[tier],
          ).toBeTruthy();
        }
      }
    });

    it('4. **Prices every model a tier can grant**', () => {
      // The most expensive version of the pricing-table hole: a plan granting
      // an unpriced model meters as FREE for whoever buys it.
      //
      // Against the vocabulary rather than against rows, so a Super Admin
      // creating a fourth plan tomorrow cannot reach an unpriced model — the
      // only tiers a row may hold are the ones checked here.
      for (const provider of AI_PROVIDERS) {
        for (const tier of AI_MODEL_TIERS) {
          const model =
            MODELS_BY_PROVIDER[provider].generationModelByTier[tier];
          expect(MODEL_PRICING[model]).toBeDefined();
        }
      }
    });

    it('**5. and the tier column can hold nothing else**', () => {
      // What makes test 4 exhaustive rather than a sample. `aiModelTier` is a
      // `VarChar(20)` on both `subscription_plans` and `organizations`, so the
      // database will accept any string — this vocabulary is the only thing
      // that says which are real, and every writer narrows through it.
      expect([...AI_MODEL_TIERS].sort()).toEqual(['FAST', 'QUALITY']);
    });
  });
});
