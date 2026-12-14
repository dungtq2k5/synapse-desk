import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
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

  it('logs its client’s errors through the logger, never as ioredis’s unhandled-error line', () => {
    const service = new ThrottlerStorageRedisService('redis://localhost:6379', {
      lazyConnect: true,
    });
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const printed = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    // ioredis's own path for a client error (`Redis#silentEmit`): it prints
    // `[ioredis] Unhandled error event` when no listener is attached.
    (
      service.redis as unknown as {
        silentEmit: (event: string, error: Error) => void;
      }
    ).silentEmit('error', new Error('Command timed out'));

    expect(printed).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining('Command timed out'),
    );
    logged.mockRestore();
    printed.mockRestore();
    service.close();
  });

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
    service.close();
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
    service.close();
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

  it('reads an unblocked key as unblocked', async () => {
    const { service } = storage();
    await expect(
      service.increment('k', 60_000, 100, 60_000, 'short'),
    ).resolves.toMatchObject({ totalHits: 3, isBlocked: false });
    service.close();
  });

  it.each([
    ['no array', 'OK', 'OK'],
    ['three numbers', [1, 2, 3], '1,2,3'],
    ['a text hit count', ['1', 2, 0, 0], '1,2,0,0'],
    ['a text expiry', [1, '2', 0, 0], '1,2,0,0'],
    ['a text block flag', [1, 2, '0', 0], '1,2,0,0'],
    ['a text block expiry', [1, 2, 0, '0'], '1,2,0,0'],
  ])(
    'refuses %s from Redis, naming what came',
    async (_label, answer, shown) => {
      const { service, call } = storage();
      call.mockResolvedValueOnce(answer);

      await expect(
        service.increment('k', 60_000, 100, 60_000, 'short'),
      ).rejects.toThrow(
        new TypeError(`Expected four numbers from Redis, got ${shown}`),
      );
      service.close();
    },
  );

  it('closes its client without reconnecting', () => {
    const { service } = storage();
    const disconnect = jest.spyOn(service.redis, 'disconnect');
    service.close();
    expect(disconnect).toHaveBeenCalledWith(false);
  });
});
