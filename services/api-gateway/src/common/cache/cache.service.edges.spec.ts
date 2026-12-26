import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { CACHE_SCOPES } from '../config/cache.config';
import type { RedisService } from '../redis/redis.service';
import { CacheService, generationKeys } from './cache.service';

const down = () => Promise.reject(new Error('Redis is down'));
const INPUT = { organizationId: 'org-1', scope: CACHE_SCOPES.tickets };

describe('CacheService at its edges', () => {
  const build = (client: Record<string, unknown>) => {
    const redis = {
      mget: jest.fn((keys: string[]) => Promise.resolve(keys.map(() => '4'))),
      ...client,
    };
    return {
      cache: new CacheService({
        client: redis as unknown as Redis,
      } as RedisService),
      redis,
    };
  };
  const spy = (level: 'warn' | 'error') =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  const KEY = (cache: CacheService) => `${cache.buildKey(INPUT)}|#4.4`;
  afterEach(() => jest.restoreAllMocks());

  it('keys a version, zero included, and nothing for an absent one', () => {
    const { cache } = build({});
    const base = cache.buildKey(INPUT);
    expect(cache.buildKey({ ...INPUT, version: 0 })).toBe(`${base}|@0`);
    expect(cache.buildKey({ ...INPUT, version: 'v2' })).toBe(`${base}|@v2`);
    expect(cache.buildKey({ ...INPUT, version: undefined })).toBe(base);
  });

  it('**a null version is no version**', () => {
    const { cache } = build({});
    expect(cache.buildKey({ ...INPUT, version: null as never })).toBe(
      cache.buildKey(INPUT),
    );
  });

  it('**dates, lists, nested objects and numbers each key by their value**', () => {
    const { cache } = build({});
    const keyOf = (params: Record<string, unknown>) =>
      cache
        .buildKey({ ...INPUT, params })
        .split('|')
        .at(-1);

    expect(keyOf({ from: new Date('2026-01-01T00:00:00.000Z') })).toBe(
      'from=2026-01-01T00:00:00.000Z',
    );
    expect(keyOf({ from: new Date('2026-01-02T00:00:00.000Z') })).not.toBe(
      keyOf({ from: new Date('2026-01-01T00:00:00.000Z') }),
    );
    expect(keyOf({ ids: ['b', 'a'] })).toBe('ids=[b,a]');
    expect(keyOf({ filter: { b: 1, a: [2, 3] } })).toBe('filter={a=[2,3],b=1}');
    expect(keyOf({ page: 5 })).toBe('page=5');
  });

  describe('wrap', () => {
    it('a failed read is logged with its key, and the origin still answers and is stored', async () => {
      const warned = spy('warn');
      const set = jest.fn(() => Promise.resolve('OK'));
      const { cache } = build({ get: down, set });

      await expect(
        cache.wrap(INPUT, 60, () => Promise.resolve(1)),
      ).resolves.toBe(1);

      expect(warned).toHaveBeenCalledWith(
        `Cache read failed for ${KEY(cache)}: Redis is down!`,
      );
      expect(set).toHaveBeenCalledWith(KEY(cache), '1', 'EX', 60);
    });

    it('a failed write is logged with its key, and the answer still returned', async () => {
      const warned = spy('warn');
      const { cache } = build({ get: () => Promise.resolve(null), set: down });

      await expect(
        cache.wrap(INPUT, 60, () => Promise.resolve(1)),
      ).resolves.toBe(1);

      expect(warned).toHaveBeenCalledWith(
        `Cache write failed for ${KEY(cache)}: Redis is down!`,
      );
    });

    it('unreadable generations go to the origin, and say so', async () => {
      const warned = spy('warn');
      const get = jest.fn();
      const { cache } = build({ mget: down, get });

      await expect(
        cache.wrap(INPUT, 60, () => Promise.resolve(1)),
      ).resolves.toBe(1);

      expect(get).not.toHaveBeenCalled();
      expect(warned).toHaveBeenCalledWith(
        'Cache generations unreadable: Redis is down!',
      );
    });
  });

  describe('mget', () => {
    it('no inputs cost no call', async () => {
      const { cache, redis } = build({});
      await expect(cache.mget([])).resolves.toEqual([]);
      expect(redis.mget).not.toHaveBeenCalled();
    });

    it('unreadable generations answer a keyless miss for every input', async () => {
      spy('warn');
      const { cache } = build({ mget: down });
      await expect(cache.mget([INPUT, INPUT])).resolves.toEqual([
        { value: null, key: null },
        { value: null, key: null },
      ]);
    });

    it('a failed read answers a miss under each key, and is logged', async () => {
      const warned = spy('warn');
      const { cache, redis } = build({});
      redis.mget
        .mockImplementationOnce((keys: string[]) =>
          Promise.resolve(keys.map(() => '4')),
        )
        .mockImplementationOnce(down);

      await expect(cache.mget([INPUT])).resolves.toEqual([
        { value: null, key: KEY(cache) },
      ]);
      expect(warned).toHaveBeenCalledWith('Cache mget failed: Redis is down!');
    });
  });

  describe('msetEx', () => {
    const pipelined = () => {
      const set = jest.fn();
      const exec = jest.fn(() => Promise.resolve([]));
      const pipeline = jest.fn(() => ({ set, exec }));
      return { set, exec, pipeline };
    };

    it('no entries cost no pipeline', async () => {
      const { pipeline } = pipelined();
      await build({ pipeline }).cache.msetEx([], 60);
      expect(pipeline).not.toHaveBeenCalled();
    });

    it('writes each defined value with its expiry, skipping `undefined`', async () => {
      const { set, exec, pipeline } = pipelined();
      await build({ pipeline }).cache.msetEx(
        [
          { key: 'a', value: 1 },
          { key: 'b', value: undefined },
          { key: 'c', value: null },
        ],
        60,
      );
      expect(set.mock.calls).toEqual([
        ['a', '1', 'EX', 60],
        ['c', 'null', 'EX', 60],
      ]);
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it('a failed pipeline is logged, not thrown', async () => {
      const warned = spy('warn');
      const { set } = pipelined();
      const pipeline = () => ({ set, exec: down });
      await build({ pipeline }).cache.msetEx([{ key: 'a', value: 1 }], 60);
      expect(warned).toHaveBeenCalledWith(
        'Cache msetEx failed: Redis is down!',
      );
    });
  });

  describe('invalidate', () => {
    it('drops the bare key when the generations are unreadable', async () => {
      spy('warn');
      const del = jest.fn(() => Promise.resolve(1));
      const { cache } = build({ mget: down, del });
      await cache.invalidate(INPUT);
      expect(del).toHaveBeenCalledWith(cache.buildKey(INPUT));
    });

    it('a failed drop is logged with its key', async () => {
      const failed = spy('error');
      const { cache } = build({ del: down });
      await cache.invalidate(INPUT);
      expect(failed).toHaveBeenCalledWith(
        `Cache invalidation failed for ${KEY(cache)}: Redis is down!`,
      );
    });
  });

  describe('invalidateScope', () => {
    const generation = generationKeys('org-1', CACHE_SCOPES.tickets).at(-1);

    it('walks every page of the scan, deleting only pages that found keys', async () => {
      const pages: [string, string[]][] = [
        ['7', ['k1', 'k2']],
        ['9', []],
        ['0', ['k3']],
      ];
      const scan = jest.fn<
        Promise<[string, string[]] | undefined>,
        [string, ...unknown[]]
      >(() => Promise.resolve(pages.shift()));
      const del = jest.fn((...keys: string[]) => Promise.resolve(keys.length));
      const incr = jest.fn(() => Promise.resolve(1));
      const { cache } = build({ scan, del, incr });

      await expect(
        cache.invalidateScope('org-1', CACHE_SCOPES.tickets),
      ).resolves.toBe(3);

      expect(incr).toHaveBeenCalledWith(generation);
      expect(scan.mock.calls.map(([cursor]) => cursor)).toEqual([
        '0',
        '7',
        '9',
      ]);
      expect(scan.mock.calls[0]).toEqual([
        '0',
        'MATCH',
        expect.any(String),
        'COUNT',
        200,
      ]);
      expect(del.mock.calls).toEqual([['k1', 'k2'], ['k3']]);
    });

    it('a failed increment and a failed scan are both logged, and still answer', async () => {
      const failed = spy('error');
      const { cache } = build({ incr: down, scan: down });

      await expect(
        cache.invalidateScope('org-1', CACHE_SCOPES.tickets),
      ).resolves.toBe(0);

      expect(failed.mock.calls.map(([message]) => message)).toEqual([
        `Cache generation increment failed for ${generation}: Redis is down!`,
        expect.stringMatching(
          /^Cache scope invalidation failed for cache:org-1\|.+: Redis is down!$/u,
        ),
      ]);
    });
  });

  it('a clearing for every tenant that fails is logged, never thrown', async () => {
    const failed = spy('error');
    const { cache } = build({ incr: down });

    await expect(
      cache.invalidateScopeForEveryone(CACHE_SCOPES.tickets),
    ).resolves.toBeUndefined();

    expect(failed).toHaveBeenCalledWith(
      'Cache generation increment failed for cache-gen:every-tenant|tickets: Redis is down!',
    );
  });
});
