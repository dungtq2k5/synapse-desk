import * as Joi from 'joi';
import { GRPC_SERVICE_ENV, REDIS_DB_ENV } from '@synapsedesk/nest-common';

/**
 * How much earlier than a read URL's real expiry its advertised `expiresAt`
 * falls, so a client refreshing on that time does it while the URL still works
 * rather than after a download 403s. Ticket and ingestion pass the advertised
 * time on unchanged.
 */
export const READ_URL_EXPIRY_MARGIN_SECONDS = 60;

/**
 * The variables this service reads. The common ones come from nest-common's
 * fragments; the rest follow `.env.example`'s section order.
 */
export const envValidationSchema = Joi.object({
  ...GRPC_SERVICE_ENV,
  ...REDIS_DB_ENV,

  // ---------------------------------------------------------------- 3 DATA

  // NO DATABASE_URL. `storage-service` has no Postgres at all — its only state
  // is a few-minutes-lived PendingUpload, which is a cache entry, and giving it
  // a database tier for that would be provisioning a whole service for
  // something Redis's TTL already cleans up for free.

  // --------------------------------------------------------- 7 THIRD PARTY

  // A SEPARATE service account from auth-service's. That one is scoped to
  // Firebase Auth and has no Storage grant; this one is scoped to Storage and
  // has no Auth grant. Neither can do the other's job.
  FIREBASE_STORAGE_SERVICE_ACCOUNT_PATH: Joi.string().required(),
  FIREBASE_STORAGE_BUCKET: Joi.string().required(),

  // -------------------------------------------------------------- 8 POLICY

  // How long a signed upload URL — and its PendingUpload — lives.
  UPLOAD_URL_TTL_SECONDS: Joi.number().default(600),
  // How long a signed READ url lives. Short: revoking access to a ticket takes
  // effect on the next issuance, so a long TTL is how long a revoked user keeps
  // reading.
  // Above the advertised margin, or every URL would be advertised as already
  // expired.
  READ_URL_TTL_SECONDS: Joi.number()
    .integer()
    .greater(READ_URL_EXPIRY_MARGIN_SECONDS)
    .default(900),

  // --------------------------------------------------------- 9 DEVELOPMENT

  // The Storage emulator, dev and test only — production leaves it unset and
  // talks to the real bucket. Read by firebase-admin ITSELF, not by any code
  // in this service, which is why it went unvalidated for so long.
  //
  // ONE variable, deliberately: `.env` used to also carry the lower-layer
  // `STORAGE_EMULATOR_HOST` (@google-cloud/storage's own knob, URL-shaped).
  // Measured against the emulator suite: either variable alone passes 70/70
  // and neither fails everything — firebase-admin 14 translates this one down
  // to the GCS layer itself, so the second was the both-layers workaround
  // older SDKs needed, kept alive by copy-paste. `host:port`, no scheme.
  //
  // Refused under NODE_ENV=production: presigning then hands out the
  // emulator's unsigned upload endpoint instead of a signed URL.
  FIREBASE_STORAGE_EMULATOR_HOST: Joi.string()
    .optional()
    .when('NODE_ENV', { is: 'production', then: Joi.forbidden() }),

  // The SSRF escape hatch for fetching an inbound attachment from a localhost
  // source. Honored ONLY when NODE_ENV is development — `privateTargetsAllowed`
  // in `packages/nest-common`'s `guarded-target.ts` checks that itself, and that is the
  // control; this rule adds loudness, refusing to boot with `true` anywhere
  // else so a copied `.env` cannot suggest the setting works in production.
  //
  // `.optional()` first, so an ABSENT variable is fine everywhere. And
  // `invalid('true')`, not `valid('false')`: Joi CONCATENATES a `when` branch
  // onto the base, so `valid('false')` unions with `valid('true','false')` and
  // permits exactly what it looks like it forbids. Pinned in
  // `ingest-private-sources.spec.ts`.
  INGEST_ALLOW_PRIVATE_SOURCES: Joi.string()
    .valid('true', 'false')
    .optional()
    .when('NODE_ENV', { is: 'development', otherwise: Joi.invalid('true') }),
});
