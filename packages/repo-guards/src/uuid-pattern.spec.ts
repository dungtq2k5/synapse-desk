import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * `packages/contracts/src/configs/uuid.config.ts` is the one home of a UUID
 * regex: `UUID_PATTERN` (any version), `UUID_V4_PATTERN` (what
 * `crypto.randomUUID()` writes) and `UUID_IN_TEXT` (inside a longer text).
 *
 * Scanned from the code toward the contract: a hex class repeated 8 times,
 * the shape every hand-written UUID regex starts with, anywhere else in
 * source or specs is a second copy. So is 36 characters of hex and hyphens,
 * which takes text that isn't a UUID.
 */
describe('one UUID pattern', () => {
  /** `[0-9a-f]{8}` and its spellings, or `[0-9a-f-]{36}`. */
  const UUID_REGEX =
    /\[(?:0-9a-f|a-f0-9|\\da-f)(?:A-F)?(?:\]\{8\}|-\]\{36\})/gi;

  const HOME = 'packages/contracts/src/configs/uuid.config.ts';
  const SELF = 'packages/repo-guards/src/uuid-pattern.spec.ts';

  const sourceFiles = (): string[] =>
    repoFiles(
      'services/**/*.ts',
      'apps/**/*.ts',
      'apps/**/*.tsx',
      'packages/**/*.ts',
      'test/**/*.ts',
      'scripts',
    ).filter(
      (file) =>
        /\.(?:tsx?|mjs|cjs)$/.test(file) &&
        !file.includes('/generated/') &&
        file !== HOME &&
        file !== SELF,
    );

  it('**1. no file writes a UUID regex of its own**', () => {
    const violations = readListed(sourceFiles()).flatMap(({ path, text }) =>
      [...text.matchAll(UUID_REGEX)].map(
        ([match]) =>
          `${path}: ${match}… — use UUID_PATTERN, UUID_V4_PATTERN or UUID_IN_TEXT`,
      ),
    );

    expect(violations).toEqual([]);
  });

  it('**2. …and the scan can see one**', () => {
    const source = [
      'const A = /^[0-9a-f]{8}-[0-9a-f]{4}$/i;',
      'const B = /[a-f0-9]{8}-/;',
      'const C = /^[\\da-f]{8}-/;',
      'const D = /^[0-9a-fA-F]{8}-/;',
      'const E = /^[0-9a-f-]{36}$/;',
      'const hexColor = /^#[0-9a-f]{6}$/;',
    ].join('\n');

    expect([...source.matchAll(UUID_REGEX)]).toHaveLength(5);
  });

  it('**3. the scan reaches real files, specs included, and the contract is the one home**', () => {
    const files = sourceFiles();

    expect(files.length).toBeGreaterThan(1000);
    expect(files).toEqual(
      expect.arrayContaining([
        'apps/web/src/components/ask/ask-view.spec.tsx',
        'scripts/generate-k8s-config.mjs',
        'packages/grpc-proto/src/testing/tenant-probe.ts',
        'services/ticket-service/src/modules/tickets/create-claims.ts',
      ]),
    );
    expect(files).not.toContain(HOME);
    expect(readListed([HOME])[0].text.match(UUID_REGEX)).toHaveLength(2);
  });
});
