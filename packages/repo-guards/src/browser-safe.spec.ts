import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readListed,
  REPO_ROOT,
  repoFiles,
} from '@synapsedesk/testing/repo-files';

/**
 * `@synapsedesk/contracts`, `@synapsedesk/core` and `@synapsedesk/client-logic`
 * stay usable in a browser, and `client-logic` on the phone too.
 *
 * A client imports them for event names, enum values, limits and pure helpers.
 * One import of a Node built-in, Nest, gRPC, Redis or NATS anywhere in them
 * makes the package unusable where those do not exist, and the failure shows up
 * in the client's build, far from the line that caused it. `import type` counts
 * too: the types it names do not exist there either.
 *
 * So, scanned from the code: every file under each package's `src` imports
 * only relative paths and, from `core` and `client-logic`,
 * `@synapsedesk/contracts`. No manifest declares a runtime dependency beyond
 * that one.
 *
 * **`client-logic` may also name `@synapsedesk/api-client`, in `import type`
 * only**: the response types the web and the app share. The statement is
 * erased at build, so the client's runtime (React Query) never loads; a value
 * import would load it, and is refused.
 *
 * **And `client-logic` loads on Hermes**, the app's engine, which has no
 * `Intl.Segmenter` and no regex lookbehind: neither appears in its source.
 */
describe('contracts, core and client-logic are browser-safe', () => {
  /** What each package may import besides its own relative paths. */
  const ALLOWED: Record<string, ReadonlySet<string>> = {
    contracts: new Set(),
    core: new Set(['@synapsedesk/contracts']),
    'client-logic': new Set(['@synapsedesk/contracts']),
  };

  /** What a package may name in `import type` alone. */
  const TYPE_ONLY: Record<string, ReadonlySet<string>> = {
    'client-logic': new Set(['@synapsedesk/api-client']),
  };

  /** The fewest source files each scan must read: the pattern-fires floor. */
  const FLOOR: Record<string, number> = {
    contracts: 10,
    core: 10,
    'client-logic': 5,
  };

  /** Every module specifier in `source`: static, `export … from`, and `import()`. */
  const specifiers = (source: string): string[] =>
    [
      ...source.matchAll(
        /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g,
      ),
      ...source.matchAll(/(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
      ...source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);

  /** The specifiers `source` imports as VALUES: every one not in `import type`. */
  const valueSpecifiers = (source: string): string[] =>
    specifiers(
      source.replace(
        /(?:^|\n)\s*import\s+type\s[^'"]*?from\s*['"][^'"]+['"]/g,
        '',
      ),
    );

  /** A package's shipped source: its specs never reach `dist` (`tsconfig.build.json`). */
  const sources = (pkg: string) =>
    readListed(
      repoFiles(`packages/${pkg}/src`).filter(
        (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'),
      ),
    );

  it.each(Object.keys(ALLOWED))(
    '`%s` imports nothing but itself (and what it may)',
    (pkg) => {
      const files = sources(pkg);
      // The pattern-fires floor: a pathspec that matched nothing would pass.
      expect(files.length).toBeGreaterThan(FLOOR[pkg]);

      const typeOnly = TYPE_ONLY[pkg] ?? new Set<string>();
      const found = files.flatMap(({ path, text }) => {
        const values = new Set(valueSpecifiers(text));
        return specifiers(text)
          .filter((spec) => !spec.startsWith('.'))
          .filter(
            (spec) =>
              !ALLOWED[pkg].has(spec) &&
              !(typeOnly.has(spec) && !values.has(spec)),
          )
          .map((spec) => `${path}: ${spec}`);
      });

      expect(found).toEqual([]);
    },
  );

  it('a type-only import is erased from the value scan, and only that', () => {
    // Without this, a pattern that erased every import would let a value
    // import of the API client through.
    expect(
      valueSpecifiers("import type { A } from '@synapsedesk/api-client';"),
    ).toEqual([]);
    expect(
      valueSpecifiers("import { a } from '@synapsedesk/api-client';"),
    ).toEqual(['@synapsedesk/api-client']);
  });

  it('`client-logic` uses nothing Hermes lacks', () => {
    const found = sources('client-logic').flatMap(({ path, text }) =>
      [/Intl\.Segmenter/, /\(\?<[=!]/]
        .filter((pattern) => pattern.test(text))
        .map((pattern) => `${path}: ${pattern.source}`),
    );

    expect(found).toEqual([]);
  });

  it('the scan sees an import it must refuse', () => {
    // Without this, a regex that matched nothing would report both packages clean.
    expect(specifiers("import { randomUUID } from 'node:crypto';")).toEqual([
      'node:crypto',
    ]);
    expect(specifiers("import type { Redis } from 'ioredis';")).toEqual([
      'ioredis',
    ]);
    expect(
      specifiers("export {\n  a,\n  b,\n} from '@nestjs/common';"),
    ).toEqual(['@nestjs/common']);
  });

  it.each(Object.keys(ALLOWED))(
    '`%s` declares no runtime dependency beyond what it may import',
    (pkg) => {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, `packages/${pkg}/package.json`), 'utf8'),
      ) as { dependencies?: Record<string, string> };

      expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(
        [...ALLOWED[pkg]].sort(),
      );
    },
  );
});
