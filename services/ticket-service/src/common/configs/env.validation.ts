import * as Joi from 'joi';
import { DATABASE_SERVICE_ENV, REDIS_DB_ENV } from '@synapsedesk/nest-common';

/**
 * The variables this service reads. The common ones come from nest-common's
 * fragments; the rest follow `.env.example`'s section order.
 */
export const envValidationSchema = Joi.object({
  ...DATABASE_SERVICE_ENV,
  ...REDIS_DB_ENV,

  // --------------------------------------------------------------- 5 PEERS

  // The gRPC CLIENT pointed back at auth-service, for the write-time validation
  // of cross-database references (author_id, assignee_id, department_id). There
  // is no foreign key that could do this, so a service that cannot reach
  // auth-service cannot safely create a ticket — hence required, not optional.
  AUTH_SERVICE_URL: Joi.string().required(),

  // The gRPC client pointed at storage-service, for message attachments.
  // Required rather than optional: an attachment endpoint that 500s because a
  // URL was never configured is worse than a service that refuses to boot.
  STORAGE_SERVICE_URL: Joi.string().required(),

  // Required now that Domain C has shipped. It was optional for one reason —
  // "this service cannot boot until rag-service exists" — and that reason has
  // expired: the co-pilot RPCs are implemented on both sides.
  //
  // Required rather than optional for the same reason `STORAGE_SERVICE_URL` is
  // in auth-service: an AI endpoint that answers 503 because a URL was never
  // configured is indistinguishable, to whoever is on call, from rag-service
  // being down — and it stays that way until a customer complains. A service
  // that refuses to boot says which of the two it is, immediately.
  //
  // Optional in TEST only, where the suite drives `isAvailable` directly to
  // exercise both branches without standing up a Python service.
  RAG_SERVICE_URL: Joi.string().when('NODE_ENV', {
    is: 'test',
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),

  // ingestion-service: the AI ledger (draft outcomes) and attachment text
  // extraction. Required outside test for the same reason as RAG_SERVICE_URL:
  // read but never validated, a missing value fell back to an address that
  // refuses every call, and both calls swallow their failure by design, so
  // nothing reported that neither had ever worked.
  INGESTION_SERVICE_URL: Joi.string().when('NODE_ENV', {
    is: 'test',
    then: Joi.optional(),
    otherwise: Joi.required(),
  }),

  // -------------------------------------------------------------- 8 POLICY

  // How long a sender may edit their own message. Named and configured rather
  // than a hardcoded number, the same treatment OTP_EXPIRY_MINUTES gets.
  MESSAGE_EDIT_WINDOW_MINUTES: Joi.number().required(),

  // How old an upload under `pending/` must be before the hourly sweep
  // deletes it. storage-service refuses less than its confirm window.
  PENDING_UPLOAD_GRACE_SECONDS: Joi.number().integer().min(1).default(3600),
});
