import type { ConfigService } from '@nestjs/config';
import type { ShutdownCoordinator } from '@synapsedesk/nest-common';
import {
  getThrottlerConfig,
  THROTTLER_TIERS,
} from '../config/throttler.config';

describe('SkipEveryTier', () => {
  it('**skips every tier the throttler defines, so none is left counting** (known gap 80)', () => {
    const config = getThrottlerConfig(
      {
        getOrThrow: (key: string) =>
          key === 'REDIS_URL' ? 'redis://127.0.0.1:1' : 1,
      } as unknown as ConfigService,
      { register: () => undefined } as unknown as ShutdownCoordinator,
    );
    const defined = (
      config as { throttlers: { name?: string }[] }
    ).throttlers.map((tier) => tier.name);
    const storage = (config as { storage?: { close?: () => void } }).storage;
    storage?.close?.();

    expect([...THROTTLER_TIERS].sort()).toEqual([...defined].sort());
  });
});
