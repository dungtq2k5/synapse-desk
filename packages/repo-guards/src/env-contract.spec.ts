import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envDocumentedKeys, parseEnvFile } from '@synapsedesk/testing/env-file';
import { stripComments } from '@synapsedesk/testing/strip-comments';
import {
  readListed,
  readRepoFiles,
  repoFiles,
} from '@synapsedesk/testing/repo-files';

/**
 * The environment contract: the schema is the code, `.env.example` is the
 * registry, and this scan runs from the code toward the registry.
 *
 * **Six features in one working session added environment variables and not
 * one reached an example file** — Stripe twice, FCM, and
 * `WEBHOOK_ALLOW_PRIVATE_TARGETS`. That is not carelessness; it is a
 * file maintained by memory. With this scan, a new variable is a schema edit
 * and the build fails until the example catches up.
 *
 * Direction matters and this repository has landed on it five times now: a
 * registry-toward-code scan can only catch renames. The schema decides what
 * exists (§2c: `allowUnknown: true` means an undocumented variable boots
 * silently, so the schema — not `.env` — is the authoritative list).
 */
describe('the environment contract', () => {
  const REPO_ROOT = join(__dirname, '../../..');

  /**
   * Documented in `.env.example` but validated by no schema — each with the
   * reason it is real anyway. The `TWINLESS` shape: a named decision, never a
   * pattern, so a hole in the comparison cannot dress up as an exemption.
   */
  const BUILD_INJECTED: ReadonlySet<string> = new Set([
    'APP_VERSION',
    'BUILD_SHA',
    'BUILD_TIME',
    // No Joi schema validates it: the gateway binds it in Spring, and the
    // contract suite points it at a fake.
    'RESEND_BASE_URL',
    // Read by `prisma.config.ts` for `migrate dev` and the drift check, never
    // by a running service, so no service schema validates it.
    'SHADOW_DATABASE_URL',
  ]);

  /**
   * Services covered by a guard in their OWN toolchain, not this one.
   *
   * rag-service declares its variables in `rag_service/config.py` — required
   * vs optional is `os.environ[...]` vs `.get(..., default)`, at the
   * declaration site — and its guard is
   * `services/rag-service/tests/test_env_contract.py`, because a TypeScript test
   * parsing Python source would be the only thing crossing the toolchain
   * line this repository keeps everywhere else (`lint:py`, `test:py`).
   */
  const GUARDED_ELSEWHERE: Readonly<Record<string, string>> = {
    'api-gateway':
      'JUnit: services/api-gateway/src/test/java/com/synapsedesk/gateway/common/config/EnvBindingContractTest.java',
    'rag-service': 'pytest: services/rag-service/tests/test_env_contract.py',
  };

  /** services/<service> for every workspace under services/. */
  const services = (): string[] =>
    repoFiles('services/*/package.json')
      .map((file) => file.split('/')[1])
      .sort();

  /** service → its env.validation.ts source, from git rather than a guess. */
  const schemaFiles = (): Map<string, string> => {
    const map = new Map<string, string>();

    for (const { path, text } of readRepoFiles(
      'services/*/src/**/env.validation.ts',
    )) {
      map.set(path.split('/')[1], text);
    }

    return map;
  };

  /**
   * The keys of a Joi schema, read as text.
   *
   * Text rather than an import because six services' schemas live outside
   * this workspace's program; `stripComments` first because a docblock that
   * NAMES a variable must not count as validating it — the lesson every scan
   * in this repo has re-learned once.
   */
  const schemaKeys = (schema: string): Set<string> => {
    const source = stripComments(schema);

    const keys = new Set<string>();
    for (const match of source.matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)) {
      keys.add(match[1]);
    }

    return keys;
  };

  const exampleKeys = (service: string): Set<string> => {
    const path = join(REPO_ROOT, 'services', service, '.env.example');

    if (!existsSync(path)) {
      throw new Error(
        `services/${service}/.env.example does not exist — every validated ` +
          'variable must be documented there',
      );
    }

    return envDocumentedKeys(readFileSync(path, 'utf8'));
  };

  it('**covers every service** — a moved schema fails rather than skips', () => {
    // The corpus floor. The gateway's schema already sits at a different path
    // (`common/config/` vs `common/configs/`) and is still found — though NOT
    // because `**` is generous: in a git pathspec `a/**/b` requires at least
    // one intervening component, so a schema moved to `services/x/src/` directly
    // would be MISSED by the glob above. What holds then is this very
    // assertion: `covered` is compared against the real service list, so the
    // dropped service goes red — reading as "schema missing", which is close
    // enough to point at the move. A renamed schema, or a new service with no
    // schema at all, lands in the same diff rather than silently outside the
    // scan.
    const covered = [
      ...schemaFiles().keys(),
      ...Object.keys(GUARDED_ELSEWHERE),
    ].sort();

    expect(covered).toEqual(services());
    expect(schemaFiles().size).toBeGreaterThanOrEqual(5);
  });

  it('every guard named elsewhere is a file in the repository', () => {
    // The labels are read by nobody else, so a guard that moved or was deleted
    // would leave this one pointing at nothing while it still passed.
    for (const guard of Object.values(GUARDED_ELSEWHERE)) {
      const path = guard.slice(guard.indexOf(': ') + 2);
      expect(repoFiles(path)).toEqual([path]);
    }
  });

  describe.each([...schemaFiles().entries()])('%s', (service, schema) => {
    it('parses at least ten schema keys — the pattern-fires floor', () => {
      // A formatting change that broke the key regex would empty the set and
      // make both directions below vacuously green. The smallest schema
      // (storage-service) holds 13 keys; ten is the floor with margin.
      expect(schemaKeys(schema).size).toBeGreaterThanOrEqual(10);
    });

    it('**every validated variable is documented in .env.example**', () => {
      const documented = exampleKeys(service);
      const missing = [...schemaKeys(schema)].filter(
        (key) => !documented.has(key),
      );

      expect(missing).toEqual([]);
    });

    it('**everything documented is real** — validated, or a named exemption', () => {
      const validated = schemaKeys(schema);
      const phantom = [...exampleKeys(service)].filter(
        (key) => !validated.has(key) && !BUILD_INJECTED.has(key),
      );

      expect(phantom).toEqual([]);
    });
  });

  it('**no tracked env file references docs/archive/**', () => {
    // Tracked files are the publication boundary — an archive citation is
    // unreadable outside this repository and stale inside it. ADRs and
    // docs/reference/ links are fine: the rule is about the archive.
    // (Untracked `.env` files carry more of these; they are a developer's own
    // and do not exist in CI, so no test can hold them — their cleanup was a
    // one-time manual pass.)
    const envFiles = repoFiles('services/*/.env*', 'apps/*/.env*');

    // The corpus floor: seven services × (.env.example + .env.test).
    expect(envFiles.length).toBeGreaterThanOrEqual(14);

    const offenders = readListed(envFiles).flatMap(({ path: file, text }) => {
      return text
        .split('\n')
        .map((line, index) => ({ line, at: `${file}:${index + 1}` }))
        .filter(
          ({ line }) =>
            /docs\/archive/.test(line) ||
            /\d+-doc §/.test(line) ||
            /\bdoc \d+ §/.test(line),
        )
        .map(({ at }) => at);
    });

    expect(offenders).toEqual([]);
  });

  it('**.env.test.local is gitignored in every service**', () => {
    // The override file holds a developer's REAL test credentials (the only
    // place a real secret may live, since .env.test is tracked) — so its
    // ignoredness is a security property, asserted rather than assumed.
    for (const service of services()) {
      const path = `services/${service}/.env.test.local`;

      let ignored = true;
      try {
        execFileSync('git', ['check-ignore', '-q', path], { cwd: REPO_ROOT });
      } catch {
        ignored = false;
      }

      expect([path, ignored]).toEqual([path, true]);
    }
  });

  // -------------------------------- values that must be the SAME in two files

  describe('**one value, one spelling**', () => {
    /**
     * Variables whose whole meaning is that two services agree on them.
     *
     * **The placeholder is the contract here, not just an illustration.** A
     * developer copies both `.env.example` files, and if the two carry
     * different strings the copy PRODUCES the misconfiguration. That is what
     * happened: `INBOUND_EMAIL_SECRET` shipped as
     * `…-shared-with-the-worker` in the gateway and
     * `…-shared-with-the-gateway` in notification — each half-true, together a
     * guaranteed mismatch on step one.
     *
     * **And the mismatch is SILENT.** `manifest-contract.spec.ts` spells the
     * consequence out: `parseTicketReplyToken` returns `null`, the caller opens
     * a NEW ticket — correctly, since threading a stranger's mail onto somebody
     * else's conversation is a disclosure — and nothing is logged. It presents
     * weeks later as "threading stopped working".
     *
     * Only variables that MUST be byte-identical belong here. `DATABASE_URL`
     * appears in every service and is legitimately different in each, so a
     * blanket "same key, same value" rule would be wrong; this is a named list
     * for the same reason `BUILD_INJECTED` above is.
     */
    const SHARED: Readonly<Record<string, readonly string[]>> = {
      INBOUND_EMAIL_SECRET: ['api-gateway', 'notification-service'],
      // The domain the catch-all serves. notification writes `Reply-To` at it
      // and the gateway parses what comes back; two spellings is mail that
      // routes out and cannot route in.
      INBOUND_EMAIL_DOMAIN: ['api-gateway', 'notification-service'],
    };

    /** `KEY = value` from an example file, values trimmed, comments skipped. */
    const valueOf = (service: string, key: string): string | undefined => {
      const source = readFileSync(
        join(REPO_ROOT, `services/${service}/.env.example`),
        'utf8',
      );

      return new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm').exec(source)?.[1]?.trim();
    };

    it('**1. every shared variable reads the same in every example**', () => {
      const disagreements: string[] = [];

      for (const [key, holders] of Object.entries(SHARED)) {
        const seen = holders.map((service) => ({
          service,
          value: valueOf(service, key),
        }));

        // Absent is a disagreement too — a shared value documented in one file
        // and not the other is the same copy-and-diverge, one step earlier.
        if (new Set(seen.map(({ value }) => value)).size > 1) {
          disagreements.push(
            `${key}: ${seen
              .map(({ service, value }) => `${service}=${value ?? '(absent)'}`)
              .join(' vs ')}`,
          );
        }
      }

      expect(disagreements).toEqual([]);
    });

    it('**2. …and the reader actually finds the values**', () => {
      // A regex that stopped matching would report every pair as agreeing,
      // because `undefined === undefined`. This is the floor that stops test 1
      // passing over nothing.
      for (const [key, holders] of Object.entries(SHARED)) {
        for (const service of holders) {
          expect([service, key, valueOf(service, key)]).not.toEqual([
            service,
            key,
            undefined,
          ]);
        }
      }
    });
  });

  // -------------------------------------------- examples a service boots on

  /**
   * Every service boots on its own `.env.example`: its Joi schema, with the
   * options its `ConfigModule` uses, accepts the file. Copying the examples is
   * how a fresh machine (CI's e2e-web job included) gets its `.env` files, and
   * a value the schema refuses stops the service before it listens, as
   * `LOG_LEVEL = log` did once the schema took only the logger's levels.
   */
  it("**every example passes its own service's env schema**", async () => {
    // What an example tells you to set before it boots, by design: auth refuses
    // its published placeholder password outside NODE_ENV=test.
    const SET_BY_YOU: Readonly<Record<string, Record<string, string>>> = {
      'auth-service': { SUPER_ADMIN_PASSWORD: 'A value of your own, 12+' },
    };
    const files = repoFiles('services/*/src/**/env.validation.ts');
    const failures: string[] = [];

    for (const file of files) {
      const service = file.split('/')[1];
      const { envValidationSchema } = (await import(join(REPO_ROOT, file))) as {
        // Joi's `validate`, typed here: this package doesn't depend on joi.
        envValidationSchema: {
          validate: (value: unknown, options: object) => { error?: Error };
        };
      };
      const { error } = envValidationSchema.validate(
        {
          ...parseEnvFile(
            readFileSync(
              join(REPO_ROOT, 'services', service, '.env.example'),
              'utf8',
            ),
          ),
          ...SET_BY_YOU[service],
        },
        { allowUnknown: true, abortEarly: false },
      );
      if (error) failures.push(`${service}: ${error.message}`);
    }

    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(failures).toEqual([]);
  });

  // ------------------------------- database URLs that reach compose's databases

  /**
   * Every service's example database URL names the user, password, port and
   * database that `docker-compose.yml` creates from the root `.env.example`.
   * Copying the examples is how a machine (a developer's, or CI's e2e-web job)
   * gets its `.env` files, so a URL that disagrees fails the first connection
   * (`P1000: Authentication failed`), as `user:password` placeholders did.
   * A `SHADOW_DATABASE_URL` names that database plus `_shadow`, which
   * `db:reset` creates.
   */
  it('**every example database URL reaches the database compose creates**', () => {
    const root = parseEnvFile(
      readFileSync(join(REPO_ROOT, '.env.example'), 'utf8'),
    );
    const byPort = new Map(
      Object.entries(root)
        .filter(([key]) => key.endsWith('_DB_PORT'))
        .map(([key, port]) => [port, root[key.replace(/_PORT$/, '_NAME')]]),
    );
    const urls = services().flatMap((service) =>
      Object.entries(
        parseEnvFile(
          readFileSync(
            join(REPO_ROOT, 'services', service, '.env.example'),
            'utf8',
          ),
        ),
      )
        .filter(([key]) => key.endsWith('DATABASE_URL'))
        .map(([key, value]) => ({
          where: `${service} ${key}`,
          url: new URL(value),
        })),
    );

    expect(urls.length).toBeGreaterThanOrEqual(5);
    expect(
      urls
        .filter(
          ({ where, url }) =>
            decodeURIComponent(url.username) !== root.DB_USER ||
            decodeURIComponent(url.password) !== root.DB_PASSWORD ||
            url.pathname.slice(1) !==
              (where.endsWith(' SHADOW_DATABASE_URL')
                ? `${byPort.get(url.port)}_shadow`
                : byPort.get(url.port)) ||
            // asyncpg refuses Prisma's `?schema=public` ("unrecognized
            // configuration parameter"), so rag-service's carries no query.
            (where.startsWith('rag-service') && url.search !== ''),
        )
        .map(({ where }) => where),
    ).toEqual([]);
  });

  // ------------------------- values that must be DERIVED from another service

  describe('**cookie lifetimes follow the tokens they carry**', () => {
    /**
     * Each gateway cookie against the auth-service lifetime of the token in it.
     *
     * The rule is the comment above the values in the gateway's
     * `.env.example`: access, refresh and 2FA run one second past their token,
     * device and tenant-selection equal theirs. It was written down and not
     * checked, and `COOKIE_REFRESH_MAX_AGE` shipped as `10081000` — 2 h 48 min,
     * against a seven-day refresh token — so an idle user was logged out while
     * the server still honoured the token.
     *
     * Each file is compared with its OWN counterpart (`.env.test` with
     * `.env.test`), so a test file that shortens a token for suite speed keeps
     * its rows true without being forced to production values.
     */
    const ROWS = [
      {
        cookie: 'COOKIE_ACCESS_MAX_AGE',
        token: 'JWT_ACCESS_EXPIRES_IN',
        unit: 'duration',
        plusMs: 1000,
      },
      {
        cookie: 'COOKIE_2FA_MAX_AGE',
        token: 'JWT_2FA_EXPIRES_IN',
        unit: 'duration',
        plusMs: 1000,
      },
      {
        cookie: 'COOKIE_REFRESH_MAX_AGE',
        token: 'REFRESH_TOKEN_TTL_DAYS',
        unit: 'days',
        plusMs: 1000,
      },
      {
        cookie: 'COOKIE_DEVICE_MAX_AGE',
        token: 'TRUSTED_DEVICE_TTL_DAYS',
        unit: 'days',
        plusMs: 0,
      },
      {
        cookie: 'COOKIE_TENANT_SELECTION_MAX_AGE',
        token: 'JWT_TENANT_SELECTION_EXPIRES_IN',
        unit: 'duration',
        plusMs: 0,
      },
    ] as const;

    const FILES = ['.env.example', '.env.test'] as const;

    const DURATION_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    const DAY_MS = DURATION_MS.d;

    /**
     * A token lifetime in milliseconds — `15m`, `1h`, `7d`, and nothing else.
     *
     * **Throws on any other form** rather than returning `undefined`.
     * jsonwebtoken also accepts `7 days` and bare numbers; a parser that
     * skipped those would drop the row they appear in and still pass.
     */
    const lifetimeMs = (value: string, unit: 'duration' | 'days'): number => {
      const match =
        unit === 'days' ? /^(\d+)$/.exec(value) : /^(\d+)([smhd])$/.exec(value);

      if (!match) {
        throw new Error(`Unrecognized ${unit} '${value}' — extend the parser`);
      }

      return unit === 'days'
        ? Number(match[1]) * DAY_MS
        : Number(match[1]) * DURATION_MS[match[2] as keyof typeof DURATION_MS];
    };

    const envOf = (service: string, file: string): Record<string, string> =>
      parseEnvFile(
        readFileSync(join(REPO_ROOT, 'services', service, file), 'utf8'),
      );

    it.each(FILES)(
      '**%s: every cookie outlives or equals its token by the rule**',
      (file) => {
        const gateway = envOf('api-gateway', file);
        const auth = envOf('auth-service', file);

        const wrong = ROWS.flatMap(({ cookie, token, unit, plusMs }) => {
          const expected = lifetimeMs(auth[token], unit) + plusMs;
          const actual = Number(gateway[cookie]);

          return actual === expected
            ? []
            : [
                `${cookie} = ${gateway[cookie]}, expected ${expected} (${token} = ${auth[token]})`,
              ];
        });

        expect(wrong).toEqual([]);
      },
    );

    it('**…and all ten lookups find a value** — the pattern-fires floor', () => {
      // A renamed key would make its row compare two absences.
      // `Number(undefined)` is `NaN` and fails the comparison today, but only
      // by accident of arithmetic; this states it.
      for (const file of FILES) {
        const gateway = envOf('api-gateway', file);
        const auth = envOf('auth-service', file);

        for (const { cookie, token } of ROWS) {
          expect([file, cookie, gateway[cookie]]).not.toEqual([
            file,
            cookie,
            undefined,
          ]);
          expect([file, token, auth[token]]).not.toEqual([
            file,
            token,
            undefined,
          ]);
        }
      }
    });

    it('the lifetime parser reads the forms in use and refuses the rest', () => {
      expect(lifetimeMs('15m', 'duration')).toBe(900_000);
      expect(lifetimeMs('1h', 'duration')).toBe(3_600_000);
      expect(lifetimeMs('7', 'days')).toBe(604_800_000);
      expect(() => lifetimeMs('7 days', 'duration')).toThrow(/unrecognized/i);
      expect(() => lifetimeMs('900', 'duration')).toThrow(/unrecognized/i);
      expect(() => lifetimeMs('7d', 'days')).toThrow(/unrecognized/i);
    });
  });

  /**
   * The code's reads against the registry: every env key a service's `src/`
   * reads appears in its `.env.example`, commented or not.
   *
   * The schema checks above hold the example and the schema to each other, but
   * a key read by the code and declared in neither passed them all: ticket-service
   * read `INGESTION_SERVICE_URL` for its whole life, fell back to `localhost:0`,
   * and two features never worked on any deployment. So this scan starts from the
   * code, where a new read appears.
   *
   * A read is a `configService`/`config` `.get`/`.getOrThrow` call or a
   * `process.env` access whose key is a literal string. A key that isn't one
   * (a variable, a template) fails, so nothing escapes by being dynamic; that
   * rests on every `ConfigService` going by one of those two names, which is
   * checked too.
   */
  describe('**the code reads only declared env keys**', () => {
    /**
     * Read by the code, deliberately absent from the example, each with its
     * reason. An entry whose key nothing reads fails as stale.
     */
    const UNDOCUMENTED: Readonly<Record<string, Record<string, string>>> = {
      'auth-service': {
        REDIS_DB:
          'optional; defaults to 0, the database every other service uses',
      },
    };

    /**
     * Distinct keys each service reads today, rounded down a little: a service
     * whose reads moved to a shape this scan doesn't know fails here instead
     * of passing with nothing scanned.
     */
    const FLOOR: Readonly<Record<string, number>> = {
      'api-gateway': 32,
      'auth-service': 24,
      'ingestion-service': 18,
      'notification-service': 14,
      'storage-service': 6,
      'ticket-service': 10,
    };

    /**
     * Keys read inside `packages/`, each with the exported symbols that carry
     * the read into a service. A service whose `src/` names one of them must
     * declare the key. Every key a package reads must be listed, and every
     * listed key must still be read.
     */
    const PACKAGE_READS: Readonly<Record<string, readonly string[]>> = {
      APP_VERSION: ['readBuildInfo'],
      AUDIT_LOG_TO_CONSOLE: ['AuditPublisher'],
      BUILD_SHA: ['readBuildInfo'],
      BUILD_TIME: ['readBuildInfo'],
      DATABASE_URL: ['runDatabaseCheck'],
      NATS_URL: ['createNatsTransport', 'JetStreamModule'],
      SHUTDOWN_GRACE_MS: ['ShutdownModule'],
    };

    const CONFIG_CALL =
      /\b(?:configService|config)\.(?:get|getOrThrow)(?:<[^>()]*>)?\(\s*([^,)]*)/g;
    const ENV_DOT = /\bprocess\.env\.(\w+)/g;
    const ENV_INDEX = /\bprocess\.env\[\s*([^\]]*)\]/g;
    const ENV_KEY = /^['"]([A-Z][A-Z0-9_]*)['"]$/;

    type Scan = { reads: Map<string, string>; unscannable: string[] };

    /** Keys read (key → first file) and calls whose key isn't a literal. */
    const scan = (pathspec: string): Scan => {
      const reads = new Map<string, string>();
      const unscannable: string[] = [];
      const sources = readRepoFiles(pathspec).filter(
        ({ path }) => path.endsWith('.ts') && !/\.(e2e-)?spec\.ts$/.test(path),
      );

      for (const { path, text } of sources) {
        const code = stripComments(text);

        for (const match of code.matchAll(ENV_DOT)) {
          if (!reads.has(match[1])) reads.set(match[1], path);
        }
        for (const match of [
          ...code.matchAll(CONFIG_CALL),
          ...code.matchAll(ENV_INDEX),
        ]) {
          const key = ENV_KEY.exec(match[1].trim())?.[1];

          if (key === undefined)
            unscannable.push(`${path}: ${match[0].trim()}`);
          else if (!reads.has(key)) reads.set(key, path);
        }
      }

      return { reads, unscannable };
    };

    // The services the schema checks skip: their own toolchain guards them.
    const scanned = services().filter(
      (service) => !(service in GUARDED_ELSEWHERE),
    );
    const byService = new Map(
      scanned.map((service) => [service, scan(`services/${service}/src`)]),
    );
    const packages = scan('packages').reads;

    // `packages/testing` is test plumbing, never loaded by a running service.
    for (const [key, path] of packages) {
      if (path.startsWith('packages/testing/')) packages.delete(key);
    }

    it.each(scanned)('%s: every key read is in its .env.example', (service) => {
      const documented = exampleKeys(service);
      const allowed = UNDOCUMENTED[service] ?? {};
      const missing = [...byService.get(service)!.reads]
        .filter(([key]) => !documented.has(key) && !(key in allowed))
        .map(([key, path]) => `${key} (read in ${path})`);

      expect(missing).toEqual([]);
    });

    it.each(scanned)('%s: the scan finds its reads (the floor)', (service) => {
      expect([service, FLOOR[service]]).not.toEqual([service, undefined]);
      expect(byService.get(service)!.reads.size).toBeGreaterThanOrEqual(
        FLOOR[service],
      );
    });

    it('no read has a key the scan cannot see', () => {
      expect(
        [...byService.values()].flatMap(({ unscannable }) => unscannable),
      ).toEqual([]);
      expect(scan('packages').unscannable).toEqual([]);
    });

    it('every allowlisted key is still read (no stale entry)', () => {
      const stale = Object.entries(UNDOCUMENTED).flatMap(([service, keys]) =>
        Object.keys(keys)
          .filter((key) => !byService.get(service)?.reads.has(key))
          .map((key) => `${service}: ${key}`),
      );

      expect(stale).toEqual([]);
    });

    it('every ConfigService goes by configService or config', () => {
      // The dynamic-read check above matches those two receivers; a third name
      // would read past it unseen.
      const NAMED = [
        /(\w+)\s*:\s*ConfigService\b/g,
        /(?:const|let)\s+(\w+)\s*=\s*[\w.]+\.get(?:<ConfigService>)?\(\s*ConfigService\s*\)/g,
      ];
      const others = readRepoFiles('services', 'packages')
        .filter(({ path }) => /\/src\/.*\.ts$/.test(path))
        .filter(({ path }) => !/\.(e2e-)?spec\.ts$/.test(path))
        .flatMap(({ path, text }) => {
          const code = stripComments(text);

          return NAMED.flatMap((pattern) => [...code.matchAll(pattern)])
            .map((match) => match[1])
            .filter((name) => name !== 'configService' && name !== 'config')
            .map((name) => `${path}: ${name}`);
        });

      expect(others).toEqual([]);
    });

    it('every key a package reads is in PACKAGE_READS, and every entry is read', () => {
      expect([...packages.keys()].sort()).toEqual(
        Object.keys(PACKAGE_READS).sort(),
      );
    });

    it.each(scanned)(
      '%s: declares every key its package imports read',
      (service) => {
        const source = readRepoFiles(`services/${service}/src`)
          .filter(({ path }) => !/\.(e2e-)?spec\.ts$/.test(path))
          .map(({ text }) => stripComments(text))
          .join('\n');
        const documented = exampleKeys(service);
        const missing = Object.entries(PACKAGE_READS)
          .filter(([key]) => !documented.has(key))
          .flatMap(([key, symbols]) =>
            symbols
              .filter((symbol) => new RegExp(`\\b${symbol}\\b`).test(source))
              .map((symbol) => `${key} (through ${symbol})`),
          );

        expect(missing).toEqual([]);
      },
    );
  });
});
