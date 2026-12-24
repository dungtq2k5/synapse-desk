import * as Joi from 'joi';
import { DATABASE_SERVICE_ENV } from '@synapsedesk/nest-common';

/**
 * The variables this service reads. The common ones come from nest-common's
 * fragments; the rest follow `.env.example`'s section order.
 */
export const envValidationSchema = Joi.object({
  ...DATABASE_SERVICE_ENV,

  // --------------------------------------------------------------- 5 PEERS

  // For resolving a notification AUDIENCE from a permission code. Required:
  // an in-app notification whose recipients cannot be resolved reaches nobody,
  // and a service that boots without this would drop every one of them while
  // looking healthy.
  AUTH_SERVICE_URL: Joi.string().required(),

  // ------------------------------------------------------- 6 AUTH & SECRETS

  // Building the `Reply-To` that makes an emailed notification answerable —
  // The secret must MATCH the gateway's: it verifies what this
  // signs, and a mismatch makes every reply open a duplicate ticket rather
  // than failing visibly.
  INBOUND_EMAIL_SECRET: Joi.string().required(),
  INBOUND_EMAIL_DOMAIN: Joi.string().required(),

  // --------------------------------------------------------- 7 THIRD PARTY

  // Resend, through its HTTP API. The key's `re_` shape is checked here because
  // Resend has no free credential probe to run at boot.
  RESEND_API_KEY: Joi.string()
    .pattern(/^re_/)
    .required()
    .messages({ 'string.pattern.base': 'RESEND_API_KEY must start with re_' }),
  EMAIL_SENDER: Joi.string().required(),

  // Twilio. Optional as a group: SMS is only needed once phone verification is
  // switched on, and requiring credentials would block every other notification
  // from working in development.
  TWILIO_SID: Joi.string().optional().allow(''),
  TWILIO_AUTH_TOKEN: Joi.string().optional().allow(''),
  TWILIO_AUTH_PHONE: Joi.string().optional().allow(''),

  // FCM, optional for the same reason and with the same posture: push is one
  // channel of four, and a notification-service that refuses to start without a
  // credential takes the in-app feed and email down with it. Unset, the service
  // logs once at boot and records a FAILED delivery row per push attempt — off
  // has to be VISIBLY off in the table people read to answer "why didn't I get
  // notified", which is the half `SmsService` states and a silent no-op would
  // lose.
  //
  // `storage-service` REQUIRES its own Firebase credential, and that asymmetry
  // is deliberate: every presign needs it, so booting without one only defers
  // the failure to a request.
  FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH: Joi.string().optional().allow(''),

  // -------------------------------------------------------------- 8 POLICY

  APP_NAME: Joi.string().required(),
  // Base URL of the SPA, used to build links in outbound mail. Wrong value =
  // every reset link points somewhere useless, so it is required rather than
  // defaulted to localhost.
  APP_WEB_URL: Joi.string().uri().required(),
  SUPPORT_EMAIL: Joi.string().email().required(),

  // --------------------------------------------------------- 9 DEVELOPMENT

  // The SSRF escape hatch, for a developer's localhost receiver. Honored ONLY
  // when NODE_ENV is development — see `privateTargetsAllowed` — so a copied
  // .env cannot carry it into production.
  //
  // **Refused outright outside development too, in ADDITION to that guard and
  // never instead of it.** `packages/nest-common`'s `guarded-target.ts` is the control, because a
  // string check is a courtesy and the real refusal belongs at the enforcement
  // point. What this adds is loudness: a production
  // `.env` carrying `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` boots fine today and
  // the value is silently ignored, which teaches an operator that the setting
  // works. Failing here says otherwise, once, at the only moment anybody is
  // looking.
  //
  // `.optional()` first, so an ABSENT variable stays fine everywhere and the
  // `otherwise` branch governs only a value that is present. Both properties
  // are pinned in `webhook-private-targets.spec.ts` — including the
  // unset-`NODE_ENV` row, because a rule keyed on an environment variable is
  // only as good as its behavior when that variable is missing.
  //
  // **`invalid('true')`, not `valid('false')`, and the difference is not
  // stylistic.** Joi CONCATENATES a `when` branch onto the base rather than
  // replacing it, so `valid('false')` unions with the base's
  // `valid('true','false')` and permits exactly what it looks like it forbids.
  // Measured: with that spelling every environment accepted `true`, and the
  // behavioral rows are what caught it — the file read correctly either way.
  WEBHOOK_ALLOW_PRIVATE_TARGETS: Joi.string()
    .valid('true', 'false')
    .optional()
    .when('NODE_ENV', { is: 'development', otherwise: Joi.invalid('true') }),
});
