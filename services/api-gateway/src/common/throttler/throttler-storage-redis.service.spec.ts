import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INCREMENT,
  ThrottlerStorageRedisService,
} from './throttler-storage-redis.service';

describe('ThrottlerStorageRedisService', () => {
  const storage = () => {
    const service = new ThrottlerStorageRedisService('redis://localhost:6379', {
      lazyConnect: true,
    });
    const call = jest
      .spyOn(service.redis, 'call')
      .mockResolvedValue([3, 59_500, 0, 0]);
    return { service, call };
  };

  it('keeps the package’s keys, so a deploy carries every counter over', async () => {
    const { service, call } = storage();

    await service.increment('203.0.113.9', 60_000, 100, 60_000, 'short');

    expect(call).toHaveBeenCalledWith(
      'eval',
      INCREMENT,
      2,
      '{203.0.113.9:short}:hits',
      '{203.0.113.9:short}:blocked',
      'short',
      60_000,
      100,
      60_000,
    );
    service.onModuleDestroy();
  });

  it('answers in seconds, rounded up, as the throttler reads it', async () => {
    const { service, call } = storage();
    call.mockResolvedValueOnce([101, 1_200, 1, 59_001]);

    await expect(
      service.increment('k', 60_000, 100, 60_000, 'short'),
    ).resolves.toEqual({
      totalHits: 101,
      timeToExpire: 2,
      isBlocked: true,
      timeToBlockExpire: 60,
    });
    service.onModuleDestroy();
  });

  it('runs the package’s script byte for byte', () => {
    // The vendored copy must not drift from what every running counter was
    // written by: compared against @nest-lab/throttler-storage-redis 1.2.0's.
    const original = readFileSync(
      join(__dirname, 'throttler-storage-redis.lua.txt'),
      'utf8',
    ).trim();

    expect(INCREMENT).toBe(original);
  });
});
