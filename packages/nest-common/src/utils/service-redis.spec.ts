import type { ConfigService } from '@nestjs/config';
import { createServiceRedis } from './service-redis';

describe('createServiceRedis', () => {
  const client = (env: Record<string, unknown>) => {
    const redis = createServiceRedis(
      {
        get: (key: string) => env[key],
        getOrThrow: (key: string) => env[key],
      } as unknown as ConfigService,
      'Test',
    );
    // Nothing listens on port 1; only the options are read.
    redis.disconnect();
    return redis;
  };

  it('**uses the database `REDIS_DB` names**, and 0 without it', () => {
    const REDIS_URL = 'redis://127.0.0.1:1';

    expect(client({ REDIS_URL, REDIS_DB: 4 }).options.db).toBe(4);
    expect(client({ REDIS_URL }).options.db).toBe(0);
  });

  it('gives a command two retries, and listens for errors', () => {
    const redis = client({ REDIS_URL: 'redis://127.0.0.1:1' });

    expect(redis.options.maxRetriesPerRequest).toBe(2);
    expect(redis.listenerCount('error')).toBe(1);
  });
});
