import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * `ORGANIZATION_SLUG_PATTERN` in `packages/contracts` is the one slug rule.
 *
 * Two copies drifted once: the gateway accepted `a--b` and auth refused it, so
 * a request passed one edge and failed the next. Scanned from the code toward
 * the contract: any other `const …SLUG… = /…/` in a service or app source is a
 * second rule.
 */
describe('one organization slug pattern', () => {
  /** A const whose name contains SLUG, assigned a regex literal. */
  const SLUG_REGEX_CONST =
    /\bconst\s+(\w*SLUG\w*)\s*(?::\s*RegExp\s*)?=\s*\//gi;

  const HOME = 'packages/contracts/src/configs/organization.config.ts';

  const sourceFiles = (): string[] =>
    repoFiles(
      'services/**/*.ts',
      'apps/**/*.ts',
      'apps/**/*.tsx',
      'packages/**/*.ts',
    ).filter(
      (file) =>
        file.includes('/src/') &&
        !file.includes('/generated/') &&
        !file.endsWith('.spec.ts') &&
        file !== HOME,
    );

  it('**1. no source file declares a slug pattern of its own**', () => {
    const violations = readListed(sourceFiles()).flatMap(({ path, text }) =>
      [...text.matchAll(SLUG_REGEX_CONST)].map(
        ([, name]) => `${path}: ${name} — use ORGANIZATION_SLUG_PATTERN`,
      ),
    );

    expect(violations).toEqual([]);
  });

  it('**2. …and the scan can see one**', () => {
    const source = [
      'const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;',
      'export const SLUG_PATTERN = /^[a-z0-9-]+$/;',
      'const TYPED_SLUG: RegExp = /^[a-z]+$/;',
      "const slugLabel = 'Slug';",
    ].join('\n');

    expect(
      [...source.matchAll(SLUG_REGEX_CONST)].map(([, name]) => name),
    ).toEqual(['SLUG', 'SLUG_PATTERN', 'TYPED_SLUG']);
  });

  it('**3. the scan reaches real files, and the contract is the one home**', () => {
    const files = sourceFiles();

    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain(
      'apps/web/src/components/settings/organization-view.tsx',
    );
    expect(files).not.toContain(HOME);
    expect(readListed([HOME])[0].text).toMatch(
      /export const ORGANIZATION_SLUG_PATTERN = \//,
    );
  });
});
