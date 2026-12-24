import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import { logRedisErrors } from './redis-errors';

/**
 * A Redis client on this service's own database (`REDIS_URL`, `REDIS_DB`),
 * its errors logged under `name`.
 *
 * Shared so no client forgets `REDIS_DB`: one that did would write where the
 * service's other keys aren't, with no error. A command fails after two
 * retries rather than holding its request.
 *
 * @example useFactory: (config: ConfigService) => createServiceRedis(config, 'QuotaRedis')
 */
export function createServiceRedis(config: ConfigService, name: string): Redis {
  return logRedisErrors(
    new Redis(config.getOrThrow<string>('REDIS_URL'), {
      db: config.get<number>('REDIS_DB') ?? 0,
      maxRetriesPerRequest: 2,
    }),
    new Logger(name),
  );
}
