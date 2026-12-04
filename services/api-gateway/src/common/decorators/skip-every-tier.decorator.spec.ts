import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

  it('**no code uses a bare `@SkipThrottle()`, which skips no tier here**', () => {
    // A bare `@SkipThrottle()` skips only a tier named `default`, and this
    // gateway has none, so it reads as an exemption and exempts nothing (the
    // two webhook controllers carried one until known gap 80's review).
    const SRC = join(__dirname, '../..');
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return files(path);
        return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
      });
    const code = (path: string) =>
      readFileSync(path, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');

    const bare = files(SRC)
      .filter((path) => /SkipThrottle\(\s*\)/.test(code(path)))
      .map((path) => path.slice(SRC.length + 1));

    expect(bare).toEqual([]);
  });
});
