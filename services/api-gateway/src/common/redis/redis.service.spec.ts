import type { ConfigService } from '@nestjs/config';
import type { ShutdownCoordinator } from '@synapsedesk/nest-common';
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
});
