import { parseEnvFile } from '@synapsedesk/testing/env-file';
import { readRepoFiles, repoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * Every env file a process starts from sets every variable that process
 * requires, so it boots:
 *
 * - each demo env example (`deploy/demo/env/<service>.env.example`), for its
 *   service;
 * - the contract harness's `test/gateway-contract/gateway.env`, for the
 *   gateway it launches. A launch's own values (ports, peer URLs) are
 *   assigned over the file, but the file still sets each key, so a key the
 *   harness forgets to assign has a value rather than a dead launch.
 *
 * The scan runs from each service's schema toward the file. A required
 * variable is one the service refuses to start without:
 *
 * - a Joi schema (`env.validation.ts`): a key whose own rule says `.required()`.
 *   One required only under a condition (`.when(…, { then: Joi.required() })`)
 *   depends on a choice the env file makes, so it isn't counted;
 * - a Python service's `config.py`: an `os.environ["VAR"]` read, never
 *   `.get(...)`.
 *
 * A key with a default is optional and may stay out of the file. The file
 * must SET a required key: a commented line doesn't count.
 *
 * The demo gateway's cookie names also match the web's
 * (`apps/web/src/lib/session-cookies.ts`): the web reads the session from
 * cookies by those names, so a demo gateway setting others signs everyone
 * out on every request.
 *
 * @example a new `.required()` key in ticket-service's schema fails here until
 *   `deploy/demo/env/ticket-service.env.example` sets it; a new required key
 *   in the gateway's schema, until `gateway.env` sets it too.
 */
describe('the env files a process starts from', () => {
  /** Required by a schema, yet never needed by the demo's running services: each with why. */
  const DEV_ONLY: Readonly<Record<string, string>> = {
    SHADOW_DATABASE_URL:
      'read by `prisma.config.ts` for `migrate dev` and the drift check, never by a running service',
  };

  /** Demo env files that belong to no service schema: each with why. */
  const NO_SCHEMA: Readonly<Record<string, string>> = {
    web: 'the renderer reads its few variables directly, with no env schema',
    tools: 'not a service: the seeds, run by hand on the demo network',
  };

  /** Services that start with no variable set, so their set is exactly empty: each with why. */
  const NOTHING_REQUIRED: Readonly<Record<string, string>> = {
    'speech-service':
      'every variable has a correct default, and none is a URL or a secret',
  };

  /** service -> the keys it requires, read from its schema as text. */
  const required = (): Map<string, Set<string>> => {
    const byService = new Map<string, Set<string>>();

    for (const { path, text } of readRepoFiles(
      'services/*/src/**/env.validation.ts',
    )) {
      // Each key's rule runs to the next top-level key.
      const parts = stripComments(text).split(/^ {2}([A-Z][A-Z0-9_]*):/m);
      const keys = new Set<string>();
      for (let i = 1; i < parts.length; i += 2) {
        if (/(?<!Joi)\.required\(\)/.test(parts[i + 1])) keys.add(parts[i]);
      }
      byService.set(path.split('/')[1], keys);
    }

    for (const { path, text } of readRepoFiles(
      'services/*/*_service/config.py',
    )) {
      byService.set(
        path.split('/')[1],
        new Set(
          [...text.matchAll(/os\.environ\["([A-Z][A-Z0-9_]*)"\]/g)].map(
            ([, key]) => key,
          ),
        ),
      );
    }

    return byService;
  };

  /** The env files a process starts from that aren't demo files, and the service each starts. */
  const STARTS: Readonly<Record<string, string>> = {
    'test/gateway-contract/gateway.env': 'api-gateway',
  };

  /** service -> the keys its demo example sets. */
  const demo = (): Map<string, Set<string>> =>
    new Map(
      readRepoFiles('deploy/demo/env/*.env.example').map(({ path, text }) => [
        path.split('/').pop()!.replace('.env.example', ''),
        new Set(Object.keys(parseEnvFile(text))),
      ]),
    );

  it('covers every demo env file: a service schema, or a named exemption', () => {
    const schemas = required();
    const files = [...demo().keys()];

    // The corpus floor: eight services and the two named exemptions.
    expect(files.length).toBeGreaterThanOrEqual(10);
    expect(
      files.filter((name) => !schemas.has(name) && !(name in NO_SCHEMA)),
    ).toEqual([]);
    // Every service with a schema has a demo file.
    expect(
      [...schemas.keys()].filter((service) => !files.includes(service)),
    ).toEqual([]);
    for (const service of schemas.keys()) {
      expect(repoFiles(`deploy/demo/env/${service}.env.example`)).toHaveLength(
        1,
      );
    }
  });

  it('reads enough required keys from each schema to mean something', () => {
    // A formatting change that broke a pattern would empty a set and make the
    // row below vacuously green. The smallest (rag-service) requires 4.
    const thin = [...required()].filter(
      ([service, keys]) => !(service in NOTHING_REQUIRED) && keys.size < 4,
    );
    expect(thin.map(([service]) => service)).toEqual([]);
    expect(required().size).toBeGreaterThanOrEqual(8);
    for (const service of Object.keys(NOTHING_REQUIRED)) {
      expect([...(required().get(service) ?? ['no schema read'])]).toEqual([]);
    }
  });

  it('**every key a service requires is set in its demo env example**', () => {
    const files = demo();
    const missing = [...required()].flatMap(([service, keys]) =>
      [...keys]
        .filter((key) => !(key in DEV_ONLY) && !files.get(service)?.has(key))
        .map((key) => `${service}: ${key}`),
    );

    expect(missing).toEqual([]);
  });

  it('**every key a service requires is set in each other env file it starts from**', () => {
    const schemas = required();
    const missing = Object.entries(STARTS).flatMap(([file, service]) => {
      const [{ text }] = readRepoFiles(file);
      const set = new Set(Object.keys(parseEnvFile(text)));
      const keys = schemas.get(service);
      // A start whose service has no schema read would be vacuously green.
      expect(keys?.size).toBeGreaterThanOrEqual(4);

      return [...keys!]
        .filter((key) => !(key in DEV_ONLY) && !set.has(key))
        .map((key) => `${file}: ${key}`);
    });

    expect(missing).toEqual([]);
  });

  it('**the demo gateway names its session cookies as the web reads them**', () => {
    const web = readRepoFiles('apps/web/src/lib/session-cookies.ts')[0].text;
    const named = (constant: string) =>
      new RegExp(`${constant} = '([^']+)'`).exec(web)?.[1];
    const [gateway] = readRepoFiles('deploy/demo/env/api-gateway.env.example');
    expect(gateway).toBeDefined();

    const env = parseEnvFile(gateway.text);
    expect([env.JWT_ACCESS_NAME, env.JWT_REFRESH_NAME]).toEqual([
      named('ACCESS_COOKIE'),
      named('REFRESH_COOKIE'),
    ]);
    expect(named('ACCESS_COOKIE')).toBe('access_token');
  });
});
