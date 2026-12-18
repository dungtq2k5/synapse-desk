import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { repoFiles, REPO_ROOT } from '@synapsedesk/testing/repo-files';

/**
 * A global setup reaches a source-only package by path, never by its name.
 *
 * Jest loads a `globalSetup` or `globalTeardown` file, and everything it
 * imports, without the config's `moduleNameMapper`, and Playwright's global
 * setup has no mapper at all. A workspace package with no build (no `main`,
 * no `exports`) resolves only through that mapper, so imported by name there
 * it fails the whole run at start ("Cannot find module") while every unit gate
 * stays green. The files are the ones the configs name, followed through their
 * relative imports.
 */
describe('a global setup imports no source-only package by name', () => {
  /** Workspace packages with nothing to resolve to: no `main` and no `exports`. */
  const sourceOnly = (): string[] =>
    repoFiles('packages/')
      .filter((path) => /^packages\/[^/]+\/package\.json$/.test(path))
      .map(
        (path) =>
          JSON.parse(readFileSync(join(REPO_ROOT, path), 'utf8')) as {
            name: string;
            main?: string;
            exports?: unknown;
          },
      )
      .filter((manifest) => !manifest.main && !manifest.exports)
      .map((manifest) => manifest.name);

  /** `globalSetup: '…'` and `globalTeardown: '…'`, as a config names them. */
  const SETUP = /\bglobal(?:Setup|Teardown):\s*['"]([^'"]+)['"]/g;

  /** The files a config names, resolved from its directory (`<rootDir>` is it). */
  const setupFilesOf = (config: string, source: string): string[] =>
    [...source.matchAll(SETUP)].map(([, path]) =>
      relative(
        REPO_ROOT,
        resolve(
          join(REPO_ROOT, dirname(config)),
          path.replace('<rootDir>', '.'),
        ),
      ),
    );

  /** `from '…'`, `import('…')` and `require('…')` specifiers. */
  const SPECIFIER =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

  /** A relative specifier as a repo path, if it names a `.ts` file that `exists`. */
  const resolveRelative = (
    from: string,
    specifier: string,
    exists: (path: string) => boolean,
  ): string | null => {
    const base = relative(
      REPO_ROOT,
      resolve(join(REPO_ROOT, dirname(from)), specifier),
    );
    return (
      [base, `${base}.ts`, join(base, 'index.ts')].find(
        (candidate) => candidate.endsWith('.ts') && exists(candidate),
      ) ?? null
    );
  };

  /**
   * Every `file:line: specifier` naming a source-only package, in the files
   * and everything they reach by relative import.
   */
  const offendersFrom = (
    files: string[],
    read: (path: string) => string,
    exists: (path: string) => boolean,
    packages: string[],
  ): { reached: Set<string>; found: string[] } => {
    const reached = new Set<string>();
    const found: string[] = [];
    const queue = [...files];
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (reached.has(file)) continue;
      reached.add(file);
      const source = read(file);
      for (const match of source.matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (specifier.startsWith('.')) {
          const next = resolveRelative(file, specifier, exists);
          if (next) queue.push(next);
        } else if (
          packages.some(
            (name) => specifier === name || specifier.startsWith(`${name}/`),
          )
        ) {
          const line = source.slice(0, match.index).split('\n').length;
          found.push(`${file}:${line}: ${specifier}`);
        }
      }
    }
    return { reached, found };
  };

  it('finds a source-only package by name, directly or one relative import away', () => {
    const files: Record<string, string> = {
      'a/setup.ts': "import { helper } from './helper';\n",
      'a/helper.ts':
        "import { ok } from './ok';\nexport { x } from '@synapsedesk/testing/repo-files';\n",
    };
    const read = (path: string) => files[path] ?? '';
    const exists = (path: string) => path in files;

    expect(
      offendersFrom(['a/setup.ts'], read, exists, ['@synapsedesk/testing'])
        .found,
    ).toEqual(['a/helper.ts:2: @synapsedesk/testing/repo-files']);
    expect(
      offendersFrom(['a/setup.ts'], read, exists, ['@synapsedesk/contracts'])
        .found,
    ).toEqual([]);
  });

  it('no global setup or teardown reaches a source-only package by name', () => {
    const configs = repoFiles('services/', 'test/', 'apps/').filter((path) =>
      /(?:^|\/)(?:jest[\w.-]*|playwright)\.config\.ts$/.test(path),
    );
    const files = [
      ...new Set(
        configs.flatMap((config) =>
          setupFilesOf(config, readFileSync(join(REPO_ROOT, config), 'utf8')),
        ),
      ),
    ];
    const packages = sourceOnly();

    const { reached, found } = offendersFrom(
      files,
      (path) => readFileSync(join(REPO_ROOT, path), 'utf8'),
      (path) => existsSync(join(REPO_ROOT, path)),
      packages,
    );

    expect(found).toEqual([]);
    // Floors: the packages and setups this reads, and that the walk follows
    // imports (the system stack's providers are three hops from its setup).
    expect(packages).toContain('@synapsedesk/testing');
    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(reached).toContain('test/system/utils/providers.ts');
  });
});
