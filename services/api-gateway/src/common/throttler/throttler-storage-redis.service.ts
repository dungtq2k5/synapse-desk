import { Injectable, Logger } from '@nestjs/common';
import { logRedisErrors } from '@synapsedesk/nest-common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import Redis, { type RedisOptions } from 'ioredis';

/** What `increment` answers, as `@nestjs/throttler` reads it. */
type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/**
 * The throttler's counters in Redis: one atomic script per request, keyed by
 * the throttler's tracker and tier.
 *
 * Vendored from `@nest-lab/throttler-storage-redis` 1.2.0 (MIT), which
 * declares itself incompatible with Nest 12 and is no longer released. The
 * keys (`{<key>:<throttler>}:hits` and `:blocked`) and the script are its
 * own, unchanged, so a deploy neither resets nor doubles anyone's counters or
 * blocks. Its script credits wyattjoh's rate-limit-redis.
 *
 * Built from a URL only, and it closes the client it built (`close()`, which
 * the shutdown order calls with the stores): a client passed in would leak
 * past `app.close()` (see `redis-clients.spec.ts`).
 */
@Injectable()
export class ThrottlerStorageRedisService implements ThrottlerStorage {
  readonly redis: Redis;

  constructor(url: string, options: RedisOptions = {}) {
    this.redis = logRedisErrors(
      new Redis(url, options),
      new Logger('ThrottlerStorage'),
    );
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const results = await this.redis.call(
      'eval',
      INCREMENT,
      2,
      `{${key}:${throttlerName}}:hits`,
      `{${key}:${throttlerName}}:blocked`,
      throttlerName,
      ttl,
      limit,
      blockDuration,
    );
    if (!Array.isArray(results) || results.length !== 4) {
      throw new TypeError(
        `Expected four numbers from Redis, got ${String(results)}`,
      );
    }
    const [totalHits, timeToExpire, isBlocked, timeToBlockExpire] =
      results as unknown[];
    if (
      typeof totalHits !== 'number' ||
      typeof timeToExpire !== 'number' ||
      typeof isBlocked !== 'number' ||
      typeof timeToBlockExpire !== 'number'
    ) {
      throw new TypeError(
        `Expected four numbers from Redis, got ${String(results)}`,
      );
    }

    return {
      totalHits,
      timeToExpire: Math.ceil(timeToExpire / 1000),
      isBlocked: isBlocked === 1,
      timeToBlockExpire: Math.ceil(timeToBlockExpire / 1000),
    };
  }

  /** Closes the client this storage built; the shutdown order calls it. */
  close(): void {
    this.redis.disconnect(false);
  }
}

/**
 * Counts a hit, and blocks the key for `blockDuration` once it passes
 * `limit`; an expired block resets the count to this hit. Every time is in
 * milliseconds. Byte for byte the package's script, whitespace trimmed as it
 * trimmed it.
 */
export const INCREMENT = `
      local hitKey = KEYS[1]
      local blockKey = KEYS[2]
      local throttlerName = ARGV[1]
      local ttl = tonumber(ARGV[2])
      local limit = tonumber(ARGV[3])
      local blockDuration = tonumber(ARGV[4])

      local totalHits = redis.call('INCR', hitKey)
      local timeToExpire = redis.call('PTTL', hitKey)
      
      if timeToExpire <= 0 then
        redis.call('PEXPIRE', hitKey, ttl)
        timeToExpire = ttl
      end

      local isBlocked = redis.call('GET', blockKey)
      local timeToBlockExpire = 0

      if isBlocked then
        timeToBlockExpire = redis.call('PTTL', blockKey)
      elseif totalHits > limit then
        redis.call('SET', blockKey, 1, 'PX', blockDuration)
        isBlocked = '1'
        timeToBlockExpire = blockDuration
      end

      if isBlocked and timeToBlockExpire <= 0 then
        redis.call('DEL', blockKey)
        redis.call('SET', hitKey, 1, 'PX', ttl)
        totalHits = 1
        timeToExpire = ttl
        isBlocked = false
      end

      return { totalHits, timeToExpire, isBlocked and 1 or 0, timeToBlockExpire }
    `
  .replace(/^\s+/gm, '')
  .trim();
