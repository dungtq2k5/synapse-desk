import * as Joi from 'joi';
import { DATABASE_SERVICE_ENV, REDIS_DB_ENV } from '@synapsedesk/nest-common';
import { AI_PROVIDERS, DEFAULT_AI_PROVIDERS } from '@synapsedesk/contracts';

/**
 * The variables this service reads. The common ones come from nest-common's
 * fragments; the rest follow `.env.example`'s section order.
 */
export const envValidationSchema = Joi.object({
  ...DATABASE_SERVICE_ENV,
  ...REDIS_DB_ENV,

  // ---------------------------------------------------------------- 3 DATA

  // Required: the vector store is not optional infrastructure for a service
  // whose whole purpose is producing vectors, and a worker that boots without
  // it fails on the first document rather than at startup.
  QDRANT_URL: Joi.string().required(),

  // --------------------------------------------------------------- 5 PEERS

  // Required, not optional: `created_by_id` and `department_id` carry no
  // foreign key, so a service that cannot reach auth-service cannot safely
  // create a document. The storage quota gate reads it too.
  AUTH_SERVICE_URL: Joi.string().required(),

  // Required for the same reason: without it `POST /documents/presign` has no
  // way to sign anything, and an endpoint that 500s because a URL was never
  // configured is worse than a service that refuses to boot.
  STORAGE_SERVICE_URL: Joi.string().required(),

  // Required as an address; an outage only skips `NEGATIVE_FEEDBACK` for the
  // night, so it is not a boot dependency in any other sense.
  TICKET_SERVICE_URL: Joi.string().required(),

  // Optional in TEST only, where suites fake the CONFLICTING judge. Anywhere
  // else a missing address would leave every document unchecked in silence.
  RAG_SERVICE_URL: Joi.string().when('NODE_ENV', {
    is: 'test',
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),

  // --------------------------------------------------------- 7 THIRD PARTY

  // Required in every environment EXCEPT test, where the pipeline runs against
  // a substitute embedding client — deliberately, so the ingestion tests
  // need no API key, no network and no per-run spend.
  //
  // Not needed either with INGESTION_OFFLINE_MODEL, which calls no provider.
  // Nor while embeddings come from Ollama (AI_EMBEDDING_PROVIDER=ollama).
  GEMINI_API_KEY: Joi.string().when('NODE_ENV', {
    is: 'test',
    then: Joi.optional(),
    otherwise: Joi.when('INGESTION_OFFLINE_MODEL', {
      // The raw value too, as a sibling may be read before it's converted;
      // `required()` so an absent switch doesn't match.
      is: Joi.valid(true, 'true').required(),
      then: Joi.optional(),
      otherwise: Joi.when('AI_EMBEDDING_PROVIDER', {
        is: 'ollama',
        then: Joi.optional(),
        otherwise: Joi.required(),
      }),
    }),
  }),

  // Which provider embeds chunks: `gemini` or `ollama`. rag-service embeds
  // queries by its own copy of this switch, and the two must agree; a
  // mismatch finds no collection for its model and holds rather than mixing
  // two models' vectors.
  AI_EMBEDDING_PROVIDER: Joi.string()
    .valid(...AI_PROVIDERS)
    .default(DEFAULT_AI_PROVIDERS.embedding),

  // The Ollama server, required while a role says `ollama`.
  OLLAMA_BASE_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .when('AI_EMBEDDING_PROVIDER', {
      is: 'ollama',
      then: Joi.required(),
      otherwise: Joi.optional(),
    }),

  // The context every Ollama call asks for; its own default truncates silently.
  OLLAMA_NUM_CTX: Joi.number().integer().min(512).default(8192),

  // Each embedding request's deadline, per provider. A request past it is
  // retried like a rate limit, within the pipeline's cap. Gemini answers a
  // 32-chunk batch in about 2 s; Ollama on the CPU takes about 6 s, plus a
  // cold model load.
  GEMINI_EMBED_TIMEOUT_MS: Joi.number().integer().min(1000).default(30_000),
  OLLAMA_EMBED_TIMEOUT_MS: Joi.number().integer().min(1000).default(120_000),

  // --------------------------------------------------------- 9 DEVELOPMENT

  // The model-free embedding client, for the end-to-end stack only: rag-service's
  // offline vectors, so its offline answers find what was uploaded. Refused
  // under NODE_ENV=production, where a document must be embedded for real.
  INGESTION_OFFLINE_MODEL: Joi.boolean()
    .default(false)
    .when('NODE_ENV', { is: 'production', then: Joi.invalid(true) }),
});
