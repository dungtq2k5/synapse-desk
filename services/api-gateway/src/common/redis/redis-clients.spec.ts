import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Redis connections', () => {
  /**
   * Who is allowed to construct a Redis connection.
   *
   * The doc's premise was *"seven `new Redis(...)` sites, replace them with one"*.
   * Read as written that is wrong in three places, and each is wrong for a reason
   * worth keeping rather than a detail worth fixing — so the list below is the
   * corrected version, pinned.
   *
   * **The concern the doc actually names is an EIGHTH ad-hoc client**, and a count
   * that only ever goes up is not caught by review. This is.
   */
  const SRC = join(__dirname, '../..');

  /** Every `.ts` under `src/`, excluding specs. */
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, out);
      else if (path.endsWith('.ts') && !path.endsWith('.spec.ts'))
        out.push(path);
    }

    return out;
  };

  /**
   * Source with comments removed.
   *
   * Without this the sweep flags `throttler.config.ts`, whose docblock explains
   * why it does NOT pass `new Redis(...)` — a file caught for describing the rule
   * it follows. A scan that cannot tell code from prose reports the careful files
   * and teaches everyone to add an exemption.
   */
  const code = (path: string): string =>
    readFileSync(path, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

  const constructors = () =>
    walk(SRC)
      .filter((path) => /new Redis\(/.test(code(path)))
      .map((path) => path.slice(SRC.length + 1))
      .sort();

  it('**only the shared provider and its exceptions construct a client**', () => {
    // Sorted, so this reads as a set rather than as an order somebody has to
    // preserve.
    expect(constructors()).toEqual([
      // A pub/sub PAIR. A client in subscriber mode may issue no other
      // commands, so the subscriber cannot be the shared one — and
      // `createAdapter` wants a matched pair whose lifetime is the adapter's.
      'common/adapters/redis-io.adapter.ts',

      // The shared connection. Everything that can share, shares.
      'common/redis/redis.service.ts',

      // The throttler's own, built from the URL it's handed and closed on
      // shutdown (vendored from @nest-lab/throttler-storage-redis). Its own
      // options: a bounded retry, so a hung Redis reaches the guard as an
      // error. See the next row for why it's handed a URL.
      'common/throttler/throttler-storage-redis.service.ts',

      // The OPPOSITE options, deliberately: one attempt, a command timeout, and
      // no offline queue. On the shared client the probe would buffer its
      // command through an outage and report UP the moment Redis returned,
      // having reported nothing while it was down.
      'modules/health/redis-health.service.ts',
    ]);
  });

  it('**every client a request waits on is bounded** (known gap 80)', () => {
    // The health probe has its own, stricter options, and the adapter's
    // subscriber must queue (`redis-io.adapter.ts` says why); every other
    // constructor passes the bound, so a down or hung Redis answers within a
    // second instead of holding the request.
    const unbounded = constructors()
      .filter((path) => path !== 'modules/health/redis-health.service.ts')
      .filter(
        (path) =>
          !/new Redis\([^;]*BOUNDED_REDIS_OPTIONS/.test(
            code(join(SRC, path)),
          ) && !/throttler-storage-redis\.service\.ts$/.test(path),
      );
    expect(unbounded).toEqual([]);
    // The throttler's storage builds from what it's handed: the config hands
    // it the bound.
    expect(code(join(SRC, 'common/config/throttler.config.ts'))).toMatch(
      /new ThrottlerStorageRedisService\([\s\S]*BOUNDED_REDIS_OPTIONS/,
    );
  });

  it('and the throttler is handed a URL, never an instance', () => {
    // `ThrottlerStorageRedisService` closes the connection it builds, so it is
    // built from the URL: an instance passed in would leak past shutdown,
    // harmless in a pod, and exactly what makes a test process hang after
    // `app.close()` with no visible cause.
    //
    // Asserted so that "consolidate the last one" does not look like tidying.
    const source = readFileSync(
      join(SRC, 'common/config/throttler.config.ts'),
      'utf8',
    );

    expect(source).toMatch(
      /new ThrottlerStorageRedisService\(\s*configService\.getOrThrow<string>\('REDIS_URL'\)/,
    );
  });

  it('and the sweep sees files at all', () => {
    // Guards the guard: a walk that returns nothing reports "no stray clients"
    // exactly as confidently as a clean tree does.
    expect(walk(SRC).length).toBeGreaterThan(100);
  });
});
