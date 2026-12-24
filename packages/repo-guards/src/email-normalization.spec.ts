import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * An email address is normalized through `normalizeEmail`, never by hand.
 *
 * `users_org_email_key` is byte-exact, so one entry point that lowercases
 * without trimming (the Firebase path did) stores a second spelling of an
 * address the others would have matched. Narrowed by name: an identifier
 * ending in `email` or `sender` that is lowercased in place is a hand-rolled
 * copy. Slugs, domains and tokens share the rule but are not emails.
 */
describe('email addresses normalize through normalizeEmail', () => {
  const HAND_ROLLED =
    /\b\w*(?:email|sender)\s*\??\.(?:trim\(\)\s*\??\.toLowerCase\(\)|toLowerCase\(\)(?:\s*\??\.trim\(\))?)/gi;

  const HOME = 'packages/contracts/src/configs/email.config.ts';

  const sourceFiles = (): string[] =>
    repoFiles(
      'services/**/*.ts',
      'packages/**/*.ts',
      'apps/**/*.ts',
      'apps/**/*.tsx',
    ).filter(
      (file) =>
        file.includes('/src/') &&
        !file.includes('/generated/') &&
        !/\.spec\.tsx?$/.test(file) &&
        file !== HOME,
    );

  it('**1. no source file lowercases an address by hand**', () => {
    const violations = readListed(sourceFiles()).flatMap(({ path, text }) =>
      [...text.matchAll(HAND_ROLLED)].map(
        ([match]) => `${path}: \`${match}\` — use normalizeEmail`,
      ),
    );

    expect(violations).toEqual([]);
  });

  it('**2. …and the scan can see one**', () => {
    const source = [
      'const email = request.email?.trim().toLowerCase();',
      'email: decoded.email.toLowerCase(),',
      'const sender = event?.sender?.trim().toLowerCase();',
      'const a = adminEmail.toLowerCase().trim();',
      'const long = request.email\n  .trim()\n  .toLowerCase();',
      'const slug = request.slug.trim().toLowerCase();',
    ].join('\n');

    expect([...source.matchAll(HAND_ROLLED)]).toHaveLength(5);
  });

  it('**3. the scan reaches real files, and contracts is the one home**', () => {
    const files = sourceFiles();

    expect(files.length).toBeGreaterThan(1000);
    expect(files).toContain(
      'services/auth-service/src/modules/firebase/firebase.service.ts',
    );
    expect(files).not.toContain(HOME);
  });
});
