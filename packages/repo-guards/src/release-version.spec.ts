import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RepoFile, readRepoFiles } from '@synapsedesk/testing/repo-files';

/**
 * Every version the repository declares equals the root `package.json`'s.
 *
 * All workspaces are private and release together, so one number is the
 * release. The scan starts from the files that declare a version (every
 * `package.json` with a `version`, `pyproject.toml`, the app's config, the
 * images' `ARG APP_VERSION`, Sonar's `projectVersion` and OpenAPI's
 * `info.version`) and compares each to the root. A new file of one of those
 * kinds is checked without being listed here.
 *
 * @example
 * // docker/web.Dockerfile: ARG APP_VERSION=1.0.0 while the root says 2.0.0
 * // → fails naming docker/web.Dockerfile
 */
describe('The release version', () => {
  const ROOT = JSON.parse(
    readFileSync(join(__dirname, '../../../package.json'), 'utf8'),
  ) as { version: string };

  /** Each kind of declaring file, and how to read its version. */
  const KINDS: { pathspec: string; pattern: RegExp; atLeast: number }[] = [
    {
      pathspec: '*package.json',
      pattern: /^ {2}"version": "([^"]+)"/m,
      atLeast: 19,
    },
    {
      pathspec: '*pyproject.toml',
      pattern: /^version = "([^"]+)"/m,
      atLeast: 1,
    },
    {
      pathspec: 'apps/*/app.config.ts',
      pattern: /^ {2}version: '([^']+)'/m,
      atLeast: 1,
    },
    {
      pathspec: '*Dockerfile',
      pattern: /^ARG APP_VERSION=(\S+)$/m,
      atLeast: 3,
    },
    {
      pathspec: 'sonar-project.properties',
      pattern: /^sonar\.projectVersion=(\S+)$/m,
      atLeast: 1,
    },
    {
      pathspec: 'docs/reference/openapi.json',
      pattern: /^ {4}"version": "([^"]+)"/m,
      atLeast: 1,
    },
  ];

  const declared = (pathspec: string, pattern: RegExp) =>
    readRepoFiles(pathspec).flatMap(({ path, text }: RepoFile) => {
      const version = text.match(pattern)?.[1];
      return version === undefined ? [] : [{ path, version }];
    });

  it('1. **the scan finds every kind of declaring file**', () => {
    // The vacuity guard: a pattern that stops matching would make row 2 pass
    // by comparing nothing.
    expect(ROOT.version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const { pathspec, pattern, atLeast } of KINDS) {
      expect({
        pathspec,
        found: declared(pathspec, pattern).length >= atLeast,
      }).toEqual({
        pathspec,
        found: true,
      });
    }
  });

  it("2. **every declared version is the root package.json's**", () => {
    const drifted = KINDS.flatMap(({ pathspec, pattern }) =>
      declared(pathspec, pattern).filter(
        ({ version }) => version !== ROOT.version,
      ),
    );

    expect(drifted).toEqual([]);
  });
});
