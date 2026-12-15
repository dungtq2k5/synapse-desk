import { ConfigService } from '@nestjs/config';
import { BOUNDED_REDIS_OPTIONS } from '../redis/bounded-options';
import { ThrottlerStorageRedisService } from '../throttler/throttler-storage-redis.service';
import {
  AUTH_THROTTLER_TIER,
  getThrottlerConfig,
  REFRESH_IP_CEILING,
  REFRESH_IP_TIER,
} from './throttler.config';

jest.mock('../throttler/throttler-storage-redis.service', () => ({
  ThrottlerStorageRedisService: jest
    .fn()
    .mockImplementation(() => ({ close: jest.fn() })),
}));

describe('the throttler configuration', () => {
  const env = {
    REDIS_URL: 'redis://localhost:6379',
    THROTTLER_SHORT_TTL: 1000,
    THROTTLER_SHORT_LIMIT: 10,
    THROTTLER_MEDIUM_TTL: 10_000,
    THROTTLER_MEDIUM_LIMIT: 50,
    THROTTLER_LONG_TTL: 60_000,
    THROTTLER_LONG_LIMIT: 200,
    THROTTLER_AUTH_TTL: 60_000,
    THROTTLER_AUTH_LIMIT: 5,
  };

  it('**reads each tier from its own settings**, and adds the refresh ceiling per address', () => {
    const coordinator = { register: jest.fn() };

    const options = getThrottlerConfig(
      new ConfigService(env),
      coordinator as never,
    ) as {
      throttlers: unknown[];
    };

    expect(options.throttlers).toEqual([
      { name: 'short', ttl: 1000, limit: 10 },
      { name: 'medium', ttl: 10_000, limit: 50 },
      { name: 'long', ttl: 60_000, limit: 200 },
      { name: AUTH_THROTTLER_TIER, ttl: 60_000, limit: 5 },
      { name: REFRESH_IP_TIER, ttl: 15 * 60_000, limit: 600 },
    ]);
    expect(REFRESH_IP_CEILING).toEqual({ ttl: 900_000, limit: 600 });
  });

  it('**stores counts in bounded Redis, closed with the stores at shutdown**', async () => {
    const coordinator = { register: jest.fn() };

    const options = getThrottlerConfig(
      new ConfigService(env),
      coordinator as never,
    ) as unknown as { storage: { close: jest.Mock } };

    expect(ThrottlerStorageRedisService).toHaveBeenCalledWith(
      'redis://localhost:6379',
      { ...BOUNDED_REDIS_OPTIONS },
    );
    expect(coordinator.register).toHaveBeenCalledWith(
      'stores',
      'throttler redis',
      expect.any(Function),
    );
    await (coordinator.register.mock.calls[0][2] as () => Promise<void>)();
    expect(options.storage.close).toHaveBeenCalled();
  });

  it('a missing setting fails the boot', () => {
    const partial: Partial<typeof env> = { ...env };
    delete partial.THROTTLER_AUTH_LIMIT;

    expect(() =>
      getThrottlerConfig(new ConfigService(partial), {
        register: jest.fn(),
      } as never),
    ).toThrow('THROTTLER_AUTH_LIMIT');
  });
});
