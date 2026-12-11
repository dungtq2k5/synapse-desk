import { assertPricingTableCovers, MODEL_PRICING } from './ai-pricing.config';
import {
  AI_MODEL_TIERS,
  AI_RETRIEVAL_DEFAULTS,
  AI_SETTINGS_CLAMPS,
  ALL_CONFIGURED_MODELS,
  CHEAP_MODEL,
  clampAiSetting,
  DEFAULT_AI_MODEL_TIER,
  EMBEDDING_MODEL,
  GENERATION_MODEL_BY_TIER,
  isAiModelTier,
  MODELS_BY_PROVIDER,
  resolveAiSettings,
} from './ai-settings.config';

/**
 * The AI settings resolver, its clamps and its tier mapping, tested where
 * they are defined. Their agreement with Python is `packages/repo-guards`'
 * `ai-settings.config.spec.ts`, which reads the shared contract fixture.
 */
describe('B AI settings (unit)', () => {
  describe('resolveAiSettings', () => {
    it('1. Resolves global DEFAULTS with no tier and no overrides', () => {
      const settings = resolveAiSettings(DEFAULT_AI_MODEL_TIER);

      expect(settings).toEqual({
        generationModel: GENERATION_MODEL_BY_TIER.FAST,
        cheapModel: CHEAP_MODEL,
        embeddingModel: EMBEDDING_MODEL,
        ...AI_RETRIEVAL_DEFAULTS,
      });
    });

    it('2. Changes generationModel and NOTHING else when the tier is QUALITY', () => {
      // The row that catches the plausible-sounding extension: scaling the
      // embedding model with the tier is a full re-embed migration of every
      // tenant, and scaling the cheap model multiplies a premium
      // tenant's bill on volume calls nobody can tell apart.
      const fast = resolveAiSettings('FAST');
      const quality = resolveAiSettings('QUALITY');

      expect(quality.generationModel).not.toBe(fast.generationModel);
      expect(quality.generationModel).toBe(GENERATION_MODEL_BY_TIER.QUALITY);

      // Compared as a whole rather than field by field, so a setting added
      // later is covered by this assertion without anyone remembering to
      // extend it — which is the only way a rule like "the tier changes
      // exactly one thing" survives contact with a growing settings object.
      expect({ ...quality, generationModel: fast.generationModel }).toEqual(
        fast,
      );
    });

    it('3. Prices the QUALITY model HIGHER, which is what makes the tier safe to sell', () => {
      // A QUALITY tenant consumes the same token count for
      // several times the money. Because the budget is denominated in cost
      // rather than tokens, their spend rises accordingly and the cap keeps
      // meaning what it meant. Equal prices here would silently restore the
      // token-budgeting failure the ledger was designed to avoid.
      const fast = MODEL_PRICING[GENERATION_MODEL_BY_TIER.FAST];
      const quality = MODEL_PRICING[GENERATION_MODEL_BY_TIER.QUALITY];

      expect(quality.promptMicrosPerMillion).toBeGreaterThan(
        fast.promptMicrosPerMillion,
      );
      expect(quality.completionMicrosPerMillion).toBeGreaterThan(
        fast.completionMicrosPerMillion,
      );
    });
  });

  describe('clamps', () => {
    it('4. CLAMPS an out-of-range value rather than throwing', () => {
      // A throw would fail a tenant's request over a configuration mistake
      // that has a perfectly serviceable safe answer — and the bound is that
      // answer. Refusing to serve is the right response to a bad tenant
      // boundary, not to a topN of 5000.
      expect(clampAiSetting('topN', 5_000)).toBe(AI_SETTINGS_CLAMPS.topN.max);
      expect(clampAiSetting('topN', -1)).toBe(AI_SETTINGS_CLAMPS.topN.min);
      expect(clampAiSetting('finalContextK', 999)).toBe(
        AI_SETTINGS_CLAMPS.finalContextK.max,
      );
    });

    it('5. Falls back to the default for NaN, which no comparison would catch', () => {
      // NaN compares false against everything, so Math.min/Math.max return it
      // untouched — it would pass straight through a clamp that looked correct
      // and land in a prompt size or a threshold.
      expect(clampAiSetting('topN', Number.NaN)).toBe(
        AI_RETRIEVAL_DEFAULTS.topN,
      );
      expect(
        clampAiSetting('escalationThreshold', Number.POSITIVE_INFINITY),
      ).toBe(AI_SETTINGS_CLAMPS.escalationThreshold.max);
    });

    it('6. Leaves every shipped default UNTOUCHED', () => {
      // A default outside its own clamp is a contradiction that would surface
      // as a value nobody configured, so the two tables are asserted
      // consistent rather than assumed to be.
      for (const key of Object.keys(AI_RETRIEVAL_DEFAULTS) as Array<
        keyof typeof AI_RETRIEVAL_DEFAULTS
      >) {
        expect(clampAiSetting(key, AI_RETRIEVAL_DEFAULTS[key])).toBe(
          AI_RETRIEVAL_DEFAULTS[key],
        );
      }
    });

    it('7. Clamps EVERY numeric setting, so a new one cannot ship unbounded', () => {
      expect(Object.keys(AI_SETTINGS_CLAMPS).sort()).toEqual(
        Object.keys(AI_RETRIEVAL_DEFAULTS).sort(),
      );
    });
  });

  describe('pricing coverage', () => {
    it('8. Prices every model the settings layer can RESOLVE', () => {
      // The boot check, asserted against the real configured set rather than a
      // hand-written list — an unpriced model meters as free, and a list that
      // drifted from the mapping would be the way that happens.
      expect(() =>
        assertPricingTableCovers(ALL_CONFIGURED_MODELS),
      ).not.toThrow();
      expect(ALL_CONFIGURED_MODELS).toContain(CHEAP_MODEL);
      expect(ALL_CONFIGURED_MODELS).toContain(EMBEDDING_MODEL);
    });

    it("puts each provider's decision model, where it has one, under the boot check", () => {
      const decisionModels = Object.values(MODELS_BY_PROVIDER).flatMap(
        ({ decisionModel }) => (decisionModel ? [decisionModel] : []),
      );

      expect(decisionModels).toEqual([MODELS_BY_PROVIDER.gemini.decisionModel]);
      for (const model of decisionModels) {
        expect(ALL_CONFIGURED_MODELS).toContain(model);
        expect(MODEL_PRICING[model]).toBeDefined();
      }
    });
  });

  describe('tier narrowing', () => {
    it('recognizes a stored tier only when it is one this build knows', () => {
      expect(isAiModelTier('FAST')).toBe(true);
      expect(isAiModelTier('QUALITY')).toBe(true);
      expect(isAiModelTier('fast')).toBe(false);
      expect(isAiModelTier('PREMIUM')).toBe(false);
      expect(isAiModelTier(undefined)).toBe(false);
    });

    it('10. Maps EVERY tier to a model, so no tier resolves to undefined', () => {
      for (const tier of AI_MODEL_TIERS) {
        expect(typeof GENERATION_MODEL_BY_TIER[tier]).toBe('string');
      }
    });
  });
});
