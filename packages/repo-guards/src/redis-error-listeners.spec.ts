import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * Every Redis client a service builds listens for `'error'`.
 *
 * ioredis prints an `'error'` event with no listener itself
 * (`[ioredis] Unhandled error event: …`), outside Nest's logger, and the test
 * suites' console guard fails on that line. A command timing out during
 * shutdown on a loaded runner is enough to raise one.
 *
 * Scanned from the code: in each source file under `services/*\/src`, the
 * clients it builds (`new Redis(`, `.duplicate(`) are at most its listeners
 * (`.on('error'`, or `logRedisErrors(` from `@synapsedesk/nest-common`, which
 * attaches one). Comments are stripped first, so a docblock that mentions
 * `new Redis(` counts for nothing.
 *
 * @example a module's `useFactory: () => new Redis(url)` fails here until it
 *   returns `logRedisErrors(new Redis(url), new Logger('…'))`.
 */
describe('a Redis client in a service', () => {
  const count = (code: string, pattern: RegExp) =>
    code.match(pattern)?.length ?? 0;

  /** [clients built, listeners attached] in one file's code. */
  const tally = (source: string): [number, number] => {
    const code = stripComments(source);
    return [
      count(code, /new Redis\(|\.duplicate\(/g),
      count(code, /\.on\(\s*['"]error['"]|logRedisErrors\(/g),
    ];
  };

  const files = () =>
    readListed(
      repoFiles('services').filter(
        (path) =>
          /^services\/[^/]+\/src\//.test(path) &&
          path.endsWith('.ts') &&
          !path.endsWith('.spec.ts') &&
          !path.includes('/generated/'),
      ),
    ).filter(({ text }) => tally(text)[0] > 0);

  it('**attaches an error listener to every client it builds**', () => {
    const unheard = files()
      .map(({ path, text }) => [path, ...tally(text)] as const)
      .filter(([, built, heard]) => heard < built)
      .map(([path, built, heard]) => `${path}: ${built} built, ${heard} heard`);

    expect(unheard).toEqual([]);
  });

  it('**a service behind the gateway builds its clients with `createServiceRedis`**', () => {
    // Which applies `REDIS_DB`: a client that forgets it reads and writes a
    // database none of the service's other keys are in, with no error.
    const OTHER_DATABASE: Readonly<Record<string, string>> = {
      'services/auth-service/src/modules/sessions/revoked-sessions.ts':
        'the gateway reads its key, from the database `REDIS_URL` names',
    };
    const built = files()
      .map(({ path }) => path)
      .filter((path) => !path.startsWith('services/api-gateway/'));

    expect(built).toEqual(Object.keys(OTHER_DATABASE));
  });

  it('**the scan reaches the clients, and can tell one without a listener**', () => {
    // A walk that found nothing would pass the row above as confidently as
    // a clean tree: the gateway's clients, and the one below.
    expect(files().length).toBeGreaterThanOrEqual(5);

    expect(tally('this.redis = new Redis(url);')).toEqual([1, 0]);
    expect(
      tally(
        "const sub = pub.duplicate();\npub.on('error', log);\nsub.on('error', log);",
      ),
    ).toEqual([1, 2]);
    expect(tally('return logRedisErrors(new Redis(url), logger);')).toEqual([
      1, 1,
    ]);
    // A comment is not code.
    expect(tally('// new Redis(url) is built elsewhere')).toEqual([0, 0]);
  });
});
