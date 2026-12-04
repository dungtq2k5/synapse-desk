import type { RedisOptions } from 'ioredis';

/** How long one Redis command may take before its caller's fallback answers. */
export const REDIS_COMMAND_TIMEOUT_MS = 1_000;

/**
 * The options of every Redis client a request waits on: the shared client, the
 * throttler's, and the adapter's publisher.
 *
 * **A Redis that is down or hung fails a command within a second**, so each
 * caller's fallback (fail open, read through, ask auth-service) answers instead
 * of the request waiting. ioredis's defaults queue a command while it
 * reconnects: measured, 18–20 s per command thirty seconds into an outage, and
 * no answer at all while Redis hangs (known gap 80).
 *
 * - `enableOfflineQueue: false`: a command sent while disconnected fails at
 *   once, including in the moment after boot before the first connect.
 * - `commandTimeout`: a connected Redis that doesn't answer.
 *
 * Not the adapter's subscriber, which must queue its subscribe at boot
 * (`RedisIoAdapter`), and not BullMQ's.
 */
export const BOUNDED_REDIS_OPTIONS = {
  enableOfflineQueue: false,
  commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
  maxRetriesPerRequest: 3,
} as const satisfies RedisOptions;
