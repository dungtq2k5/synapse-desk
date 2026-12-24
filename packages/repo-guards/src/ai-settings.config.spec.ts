import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AI_MODEL_TIERS,
  AI_RETRIEVAL_DEFAULTS,
  AI_SETTINGS_CLAMPS,
  AI_PROVIDERS,
  DEFAULT_AI_PROVIDERS,
  DEFAULT_AI_MODEL_TIER,
  MODELS_BY_PROVIDER,
  OLLAMA_MODEL_DIGESTS,
  QDRANT_COLLECTION,
  QDRANT_MODEL_METADATA_KEY,
  QDRANT_PAYLOAD_FIELDS,
  EMBEDDING_DIMENSION,
  collectionAlias,
  resolveAiSettings,
  AI_MODELS,
  type AiModel,
  QUOTA_COUNTER_TTL_SECONDS,
  AI_GENERATION_PURPOSES,
  AI_GENERATION_STATUSES,
} from '@synapsedesk/contracts';
import { MODEL_PRICING } from '@synapsedesk/contracts';

describe('B AI settings (unit)', () => {
  /**
   * Read rather than imported, so this spec fails when the JSON and the TS
   * disagree instead of when TypeScript cannot resolve the module. `resolveJson-
   * Module` would also bake the file into `dist/`, which is precisely what the
   * fixture's header says it must not be — it is a test artifact, not a runtime
   * dependency of either service.
   */
  const contract = JSON.parse(
    readFileSync(
      join(__dirname, '../../contracts/src/configs/ai-settings.contract.json'),
      'utf8',
    ),
  ) as {
    modelsByProvider: Record<
      string,
      {
        cheapModel: string;
        embeddingModel: string;
        generationModelByTier: Record<string, string>;
      }
    >;
    defaultProviders: Record<string, string>;
    quotaCounterTtlSeconds: number;
    aiGeneration: { purposes: string[]; statuses: string[] };
    ollamaModelDigests: Record<string, string>;
    modelPricing: Record<string, unknown>;
    qdrant: {
      collection: string;
      modelMetadataKey: string;
      aliases: Record<string, string>;
      embeddingDimension: number;
      payloadFields: Record<string, string>;
    };
    defaultTier: string;
    retrievalDefaults: Record<string, number>;
    clamps: Record<string, { min: number; max: number }>;
  };

  describe('cross-language contract', () => {
    // The Python half of this same assertion lives in
    // `services/rag-service/tests/test_settings.py`; between them, a value changed
    // on one side and not the other fails that side's own suite.
    it('11. Matches the SHARED contract fixture the Python resolver also reads', () => {
      expect(MODELS_BY_PROVIDER).toEqual(contract.modelsByProvider);
      expect(DEFAULT_AI_PROVIDERS).toEqual(contract.defaultProviders);
      expect(OLLAMA_MODEL_DIGESTS).toEqual(contract.ollamaModelDigests);
      expect(MODEL_PRICING).toEqual(contract.modelPricing);
      expect(QDRANT_COLLECTION).toBe(contract.qdrant.collection);
      expect(QDRANT_MODEL_METADATA_KEY).toBe(contract.qdrant.modelMetadataKey);
      expect(QDRANT_PAYLOAD_FIELDS).toEqual(contract.qdrant.payloadFields);
      expect(EMBEDDING_DIMENSION).toBe(contract.qdrant.embeddingDimension);
      for (const [model, alias] of Object.entries(contract.qdrant.aliases)) {
        // A key the JSON adds must be a model this side knows.
        expect(AI_MODELS).toContain(model);
        expect(collectionAlias(model as AiModel)).toBe(alias);
      }
      expect(DEFAULT_AI_MODEL_TIER).toBe(contract.defaultTier);
      expect(AI_RETRIEVAL_DEFAULTS).toEqual(contract.retrievalDefaults);
      expect(AI_SETTINGS_CLAMPS).toEqual(contract.clamps);
    });

    it('11a. Pins the quota counter TTL and the ledger vocabularies rag-service sends', () => {
      expect(QUOTA_COUNTER_TTL_SECONDS).toBe(contract.quotaCounterTtlSeconds);
      expect(AI_GENERATION_PURPOSES).toEqual(contract.aiGeneration.purposes);
      expect(AI_GENERATION_STATUSES).toEqual(contract.aiGeneration.statuses);
    });

    it('12. Produces settings identical to the contract for EVERY tier', () => {
      // Stronger than comparing the tables field by field: it compares the
      // resolver's OUTPUT, so a divergence in how one side assembles those
      // tables is caught even when every table matches.
      for (const generation of AI_PROVIDERS) {
        for (const embedding of AI_PROVIDERS) {
          for (const tier of AI_MODEL_TIERS) {
            const models = contract.modelsByProvider[generation];
            expect(resolveAiSettings(tier, { generation, embedding })).toEqual({
              generationModel: models.generationModelByTier[tier],
              cheapModel: models.cheapModel,
              embeddingModel:
                contract.modelsByProvider[embedding].embeddingModel,
              ...contract.retrievalDefaults,
            });
          }
        }
      }
    });
  });
});
