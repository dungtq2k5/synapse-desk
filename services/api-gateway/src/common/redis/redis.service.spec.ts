import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ShutdownCoordinator } from '@synapsedesk/nest-common';
import { BOUNDED_REDIS_OPTIONS } from './bounded-options';
import { RedisService } from './redis.service';

describe('RedisService', () => {
  it('**closing before the first connect ends the client: nothing goes on reconnecting** (known gap 80)', async () => {
    const closers: (() => unknown)[] = [];
    const service = new RedisService(
      { getOrThrow: () => 'redis://127.0.0.1:1' } as unknown as ConfigService,
      {
        register: (_phase: string, _name: string, close: () => unknown) =>
          closers.push(close),
      } as unknown as ShutdownCoordinator,
    );
    service.client.on('error', () => undefined);

    const ended = new Promise<string>((resolve) => {
      service.client.once('end', () => resolve('ended'));
      setTimeout(() => resolve('still reconnecting'), 2_000).unref();
    });
    for (const close of closers) await close();

    expect(await ended).toBe('ended');
  });

  it('connects bounded to the configured URL, logs a client error and closes with the stores', () => {
    const registered: [string, string][] = [];
    const service = new RedisService(
      {
        getOrThrow: (key: string) =>
          key === 'REDIS_URL' ? 'redis://127.0.0.1:1/3' : undefined,
      } as unknown as ConfigService,
      {
        register: (phase: string, name: string) =>
          registered.push([phase, name]),
      } as unknown as ShutdownCoordinator,
    );
    const logged = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    service.client.emit('error', new Error('ECONNREFUSED'));
    service.client.disconnect();

    expect(service.client.options).toMatchObject({
      ...BOUNDED_REDIS_OPTIONS,
      port: 1,
      db: 3,
    });
    expect(logged).toHaveBeenCalledWith('Redis client error: ECONNREFUSED!');
    expect(registered).toEqual([['stores', 'redis']]);
    logged.mockRestore();
  });
});
