/**
 * @file AI model and retrieval settings — the only TypeScript file that may name a model.
 *
 * `scripts/check-model-literals.mjs` enforces that; this file and
 * `ai-pricing.config.ts` are its allowlist. Values are mirrored in
 * `rag_service/settings.py`, held honest by `ai-settings.contract.json`.
 *
 * See `docs/decisions/0007-settings-layer-owns-model-names.md`.
 */

import type { AiModel, AiProvider } from './ai-models.config';

/**
 * The tier a tenant's generation model is resolved from.
 *
 * Written to `organizations.ai_model_tier` by the Stripe webhook. Resolve
 * through {@link MODELS_BY_PROVIDER}, never around it.
 */
export const AI_MODEL_TIERS = ['FAST', 'QUALITY'] as const;
export type AiModelTier = (typeof AI_MODEL_TIERS)[number];

export const DEFAULT_AI_MODEL_TIER: AiModelTier = 'FAST';

/**
 * What a tenant's AI request is allowed to know about models and retrieval.
 *
 * Every downstream caller — both services, both languages — reads its values
 * from here and nothing else. No endpoint accepts a model name.
 */
export type AiSettings = {
  /** Resolved from the tier. The only tier-varying value. */
  generationModel: AiModel;
  /** Greeting classification and reformulation. Deliberately tier-INdependent. */
  cheapModel: AiModel;
  /** Never tenant-varying: a Qdrant collection fixes dimension at creation. */
  embeddingModel: AiModel;
  /** RRF weight on the semantic arm. */
  semanticWeight: number;
  /** RRF weight on the lexical arm. */
  lexicalWeight: number;
  /** Candidates requested from EACH arm — never scaled per arm. */
  topN: number;
  /** How many chunks survive rerank and reach the prompt. */
  finalContextK: number;
  /** Below this rerank score, the answer is `DOC_MISSING` rather than a guess. */
  escalationThreshold: number;
  /** Co-RAG review passes. `0` on the streamed hot path, `1-2` for the co-pilot. */
  coRagMaxRetries: number;
};

/** The models one provider serves, per role. */
export type ProviderModels = {
  /** Tier -> generation model. This mapping is the entire tier feature. */
  generationModelByTier: Record<AiModelTier, AiModel>;
  /**
   * Greeting classification and reformulation. It doesn't scale with the
   * tier on purpose: these are volume calls whose quality barely moves with
   * model tier, so scaling them multiplies a premium tenant's bill for no
   * perceptible gain.
   */
  cheapModel: AiModel;
  /**
   * Tenant-independent: a Qdrant collection fixes dimension at creation, and
   * each embedding model has its own collection (`collectionAliasFor`).
   */
  embeddingModel: AiModel;
  /**
   * Injection Layer B's decision model (rag-service), or `null` where this
   * provider has none and Layer B asks the cheap model instead.
   */
  decisionModel: AiModel | null;
};

/**
 * Provider -> the models it serves. Typed `AiModel`, so a model named here
 * without a price in `MODEL_PRICING` is a compile error rather than a
 * `pricingFor()` throw in production.
 *
 * @example
 * MODELS_BY_PROVIDER.ollama.generationModelByTier.FAST // the 3B
 */
export const MODELS_BY_PROVIDER: Record<AiProvider, ProviderModels> = {
  gemini: {
    generationModelByTier: {
      FAST: 'gemini-3.5-flash-lite',
      QUALITY: 'gemini-4-argon',
    },
    cheapModel: 'gemini-3.5-flash-lite',
    embeddingModel: 'gemini-embedding-2',
    decisionModel: 'gemini-decision-1',
  },
  ollama: {
    generationModelByTier: {
      FAST: 'qwen2.5:3b-instruct-q4_K_M',
      QUALITY: 'qwen2.5:7b-instruct-q4_K_M',
    },
    cheapModel: 'qwen2.5:3b-instruct-q4_K_M',
    embeddingModel: 'nomic-embed-text:v1.5',
    decisionModel: null,
  },
};

/** Which provider serves each role. Both are deployment-wide settings. */
export type AiProviders = { generation: AiProvider; embedding: AiProvider };

export const DEFAULT_AI_PROVIDERS: AiProviders = {
  generation: 'gemini',
  embedding: 'gemini',
};

/** Gemini's tier map, the default provider's: what most tests and the demo seed name. */
export const GENERATION_MODEL_BY_TIER =
  MODELS_BY_PROVIDER.gemini.generationModelByTier;

/** Gemini's cheap and embedding models, the default provider's. */
export const CHEAP_MODEL: AiModel = MODELS_BY_PROVIDER.gemini.cheapModel;
export const EMBEDDING_MODEL: AiModel =
  MODELS_BY_PROVIDER.gemini.embeddingModel;

/** Every model either provider can be configured to use — for the boot-time price check. */
export const ALL_CONFIGURED_MODELS: readonly AiModel[] = Object.values(
  MODELS_BY_PROVIDER,
).flatMap((models) => [
  ...Object.values(models.generationModelByTier),
  models.cheapModel,
  models.embeddingModel,
  ...(models.decisionModel ? [models.decisionModel] : []),
]);

/**
 * The retrieval defaults, from `docs/rag/`.
 *
 * These are guesses in the honest sense — there is no eval set yet, which is
 * exactly why they are kept out of tenant hands. They live here so
 * that when there IS an eval set, tuning them is editing one table rather than
 * finding every call site that hardcoded a `k`.
 */
export const AI_RETRIEVAL_DEFAULTS = {
  semanticWeight: 0.6,
  lexicalWeight: 0.4,
  topN: 20,
  finalContextK: 5,
  escalationThreshold: 0.3,
  coRagMaxRetries: 0,
} as const;

/**
 * Server-side bounds on every numeric setting
 *
 * Applied whether or not tenants can currently set anything, because the cost
 * of the clamp is one line now and the cost of its absence is an incident: an
 * unclamped `finalContextK` is a direct path to enormous prompts and a blown
 * budget, and the value that gets there does not have to arrive from a tenant.
 * A bad default, a migration typo or a future override all take the same path.
 */
export const AI_SETTINGS_CLAMPS: Record<
  keyof typeof AI_RETRIEVAL_DEFAULTS,
  { min: number; max: number }
> = {
  semanticWeight: { min: 0, max: 1 },
  lexicalWeight: { min: 0, max: 1 },
  topN: { min: 1, max: 100 },
  finalContextK: { min: 1, max: 20 },
  escalationThreshold: { min: 0, max: 1 },
  coRagMaxRetries: { min: 0, max: 3 },
};

/**
 * Forces a value into range. **Clamps rather than throwing** — deliberately.
 *
 * A throw here fails a tenant's request over a configuration mistake that has
 * a perfectly serviceable safe answer. The bound IS the safe answer, so the
 * request proceeds with it and the caller logs the correction. Refusing to
 * serve is the right response to a bad tenant boundary, not to a `topN` of
 * 5000.
 */
export function clampAiSetting(
  key: keyof typeof AI_RETRIEVAL_DEFAULTS,
  value: number,
): number {
  const { min, max } = AI_SETTINGS_CLAMPS[key];

  // NaN, and ONLY NaN, is special-cased. It compares false against everything,
  // so it survives Math.min/Math.max untouched and would propagate silently
  // into a prompt size or a threshold. Infinity needs no such handling — it is
  // perfectly ordered, so the clamp already resolves it to the bound, which is
  // the same safe answer any other out-of-range value gets.
  if (Number.isNaN(value)) return AI_RETRIEVAL_DEFAULTS[key];

  return Math.min(max, Math.max(min, value));
}

/**
 * Resolution steps 1 and 2, and in v1 there are only two.
 *
 * Step 3 — per-tenant overrides from `organization_ai_settings` — is additive
 * by construction: it would clamp a partial override over this result, and no
 * caller signature changes because no caller passes a model name today.
 *
 * Pure, synchronous and I/O-free on purpose. The caching, the tier lookup and
 * the invalidation all belong to the service wrapping this in each language;
 * what is shared across the two languages is exactly this function, which is
 * what makes the contract fixture a meaningful comparison.
 *
 * `providers` picks whose models fill the three roles: generation and cheap
 * from one, embedding from the other. Each service reads them once from its
 * environment.
 *
 * @example
 * resolveAiSettings('FAST', { generation: 'ollama', embedding: 'gemini' })
 */
export function resolveAiSettings(
  tier: AiModelTier,
  providers: AiProviders = DEFAULT_AI_PROVIDERS,
): AiSettings {
  const generation = MODELS_BY_PROVIDER[providers.generation];
  return {
    generationModel: generation.generationModelByTier[tier],
    cheapModel: generation.cheapModel,
    embeddingModel: MODELS_BY_PROVIDER[providers.embedding].embeddingModel,
    semanticWeight: clampAiSetting(
      'semanticWeight',
      AI_RETRIEVAL_DEFAULTS.semanticWeight,
    ),
    lexicalWeight: clampAiSetting(
      'lexicalWeight',
      AI_RETRIEVAL_DEFAULTS.lexicalWeight,
    ),
    topN: clampAiSetting('topN', AI_RETRIEVAL_DEFAULTS.topN),
    finalContextK: clampAiSetting(
      'finalContextK',
      AI_RETRIEVAL_DEFAULTS.finalContextK,
    ),
    escalationThreshold: clampAiSetting(
      'escalationThreshold',
      AI_RETRIEVAL_DEFAULTS.escalationThreshold,
    ),
    coRagMaxRetries: clampAiSetting(
      'coRagMaxRetries',
      AI_RETRIEVAL_DEFAULTS.coRagMaxRetries,
    ),
  };
}

/** Narrows an untrusted string to a tier, falling back to the default. */
export function asAiModelTier(value: string | null | undefined): AiModelTier {
  return AI_MODEL_TIERS.includes(value as AiModelTier)
    ? (value as AiModelTier)
    : DEFAULT_AI_MODEL_TIER;
}
