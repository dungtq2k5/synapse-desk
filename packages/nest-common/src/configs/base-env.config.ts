import { NODE_ENV_OPTIONS } from '@synapsedesk/contracts';
import * as Joi from 'joi';
import { DEFAULT_SHUTDOWN_GRACE_MS } from '../shutdown/shutdown.coordinator';

/**
 * The variables every Node service reads, the gateway included. Shared so a
 * value one service refuses at boot isn't one another starts with.
 *
 * @example Joi.object({ ...BASE_ENV, PORT: Joi.number().required() })
 */
export const BASE_ENV = {
  NODE_ENV: Joi.string()
    .valid(...NODE_ENV_OPTIONS)
    .required(),

  // Required with no default: an image that can't say which build it is fails
  // to boot, instead of reporting "unknown" during an incident.
  APP_VERSION: Joi.string().required(),
  BUILD_SHA: Joi.string().required(),
  BUILD_TIME: Joi.string().isoDate().required(),

  REDIS_URL: Joi.string().required(),
  NATS_URL: Joi.string().required(),

  // How long readiness is red before the servers stop accepting at shutdown
  // (`ShutdownCoordinator`), in ms. The readiness probe's period is the floor.
  SHUTDOWN_GRACE_MS: Joi.number()
    .integer()
    .min(0)
    .default(DEFAULT_SHUTDOWN_GRACE_MS),
};

/** What a service behind the gateway reads: `BASE_ENV` and its gRPC address. */
export const GRPC_SERVICE_ENV = {
  ...BASE_ENV,

  // Required rather than defaulted: a service on a wrong port looks healthy
  // and answers nothing.
  GRPC_HOST: Joi.string().required(),
  GRPC_PORT: Joi.number().required(),
};

/** What a service with its own Postgres database and durable streams reads. */
export const DATABASE_SERVICE_ENV = {
  ...GRPC_SERVICE_ENV,

  DATABASE_URL: Joi.string().required(),

  // The HTTP monitoring root, read once at boot to prove JetStream's store
  // survives a restart: a durable stream nobody can verify is worse than none
  // (ADR 0041).
  NATS_MONITOR_URL: Joi.string().uri().required(),

  // Writes every audit event `AuditPublisher` sends to the log as well.
  AUDIT_LOG_TO_CONSOLE: Joi.boolean().default(true),
};

/**
 * The Redis database a service's queues and counters live in: a whole number
 * from 0. Its own index in a test keeps a flush away from the dev data.
 */
export const REDIS_DB_ENV = {
  REDIS_DB: Joi.number().integer().min(0).default(0),
};
