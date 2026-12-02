import * as Joi from 'joi';
import { AI_PROVIDERS, NODE_ENV_OPTIONS } from '@synapsedesk/contracts';

/**
 * Keys in the shared section order (RUNTIME, BUILD, DATA, MESSAGING, PEERS,
 * THIRD PARTY, POLICY, DEVELOPMENT), the same order `.env.example` uses — one
 * of them is the schema and the other is the documentation, and a reader
 * comparing them should not have to search.
 */
export const envValidationSchema = Joi.object({
  // ------------------------------------------------------------- 1 RUNTIME

  NODE_ENV: Joi.string()
    .valid(...NODE_ENV_OPTIONS)
    .required(),

  GRPC_HOST: Joi.string().required(),
  GRPC_PORT: Joi.number().required(),

  // --------------------------------------------------------------- 2 BUILD
  // **Which build is this?**. Baked at image build time, never read
  // from git at runtime: a container has no `.git`, so a runtime lookup returns
  // nothing and the natural fallback is `"unknown"` — the answer you get at
  // exactly the moment you need the real one.
  //
  // `required()` rather than a default, and that IS the enforcement: an image
  // that cannot identify itself fails to BOOT rather than lying about what it
  // is. The Dockerfile's `test -n "$GIT_SHA"` guard is the same rule one stage
  // earlier.

  APP_VERSION: Joi.string().required(),
  BUILD_SHA: Joi.string().required(),
  BUILD_TIME: Joi.string().isoDate().required(),

  // ---------------------------------------------------------------- 3 DATA

  DATABASE_URL: Joi.string().required(),

  // BullMQ's queue, and from build-order step 2 the AI quota counter.
  REDIS_URL: Joi.string().required(),
  // A distinct index in the test environment, so a suite's flush cannot take a
  // developer's dev data with it.
  REDIS_DB: Joi.number().default(0),

  // Required: the vector store is not optional infrastructure for a service
  // whose whole purpose is producing vectors, and a worker that boots without
  // it fails on the first document rather than at startup.
  QDRANT_URL: Joi.string().required(),

  // ----------------------------------------------------------- 4 MESSAGING

  NATS_URL: Joi.string().required(),
  NATS_MONITOR_URL: Joi.string().uri().required(),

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
    .default('gemini'),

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

  // -------------------------------------------------------------- 8 POLICY

  // How long a download URL is ADVERTISED as valid, in seconds.
  //
  // storage-service mints the URL and owns its real lifetime
  // (`READ_URL_TTL_SECONDS`, 900); this service only reports an expiry to the
  // client. The two are separate settings in separate services and nothing
  // enforces the relationship, so it is stated here:
  //
  //   DOWNLOAD_URL_TTL_SECONDS  <  storage-service's READ_URL_TTL_SECONDS
  //
  // Strictly shorter, deliberately. A client refreshing on expiry then does so
  // just BEFORE the URL dies rather than just after — the failure mode of
  // getting this backwards is a download that 403s for a URL the client was
  // told was still good, which reads like a permissions bug rather than a
  // clock-skew one. The default leaves a 60-second margin.
  DOWNLOAD_URL_TTL_SECONDS: Joi.number().default(840),

  // Mirrors every audit event AuditPublisher sends to the log as well.
  AUDIT_LOG_TO_CONSOLE: Joi.boolean().default(true),

  // --------------------------------------------------------- 9 DEVELOPMENT

  // The model-free embedding client, for the end-to-end stack only: rag-service's
  // offline vectors, so its offline answers find what was uploaded. Refused
  // under NODE_ENV=production, where a document must be embedded for real.
  INGESTION_OFFLINE_MODEL: Joi.boolean()
    .default(false)
    .when('NODE_ENV', { is: 'production', then: Joi.invalid(true) }),

  // How long readiness is red before the servers stop accepting at shutdown
  // (`ShutdownCoordinator`), in ms. The readiness probe's period is the floor.
  SHUTDOWN_GRACE_MS: Joi.number().integer().min(0).default(5000),
});
