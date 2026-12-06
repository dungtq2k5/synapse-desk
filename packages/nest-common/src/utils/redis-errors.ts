import type { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { formatErrorMsg } from './format-error';

/**
 * Logs a Redis client's errors through Nest's logger, and returns the client.
 *
 * ioredis prints an `'error'` event nobody listens to on its own
 * (`[ioredis] Unhandled error event: …`), outside the logger, and a test's
 * console guard fails on it. A command timing out during shutdown is enough.
 * Every client a service builds gets this, held by
 * `packages/repo-guards/src/redis-error-listeners.spec.ts`.
 *
 * @example return logRedisErrors(new Redis(url, options), new Logger('Finance'));
 */
export function logRedisErrors<T extends Redis>(client: T, logger: Logger): T {
  client.on('error', (error: Error) =>
    logger.error(`Redis client error: ${formatErrorMsg(error)}`),
  );
  return client;
}
