import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STRIPE_API_VERSION } from '@synapsedesk/contracts';

/**
 * The version is written in THREE places and must be one number: contracts and
 * the two provisioning scripts. Test 3 refuses a fourth.
 *
 * `stripe.service.ts` imports the constant; the two provisioning scripts carry
 * the literal. That is the drift this pins: the scripts CREATE the Products,
 * Prices, portal configuration and webhook endpoint the service then READS, and
 * two API versions across that boundary is a shape mismatch nobody sees until a
 * field is missing from an object somebody already created.
 *
 * **The scripts CAN import from `packages/contracts/dist` — `generate-job-alerts.mjs`
 * and `provision-stripe.mjs` both do — and they still carry the literal.** A
 * `.mjs` file can read the built lib, so the reason is not capability: it is
 * that this test reads the scripts as TEXT. Replace a literal with an import
 * and the regex below matches nothing, `pinned` is `undefined`, and test 2
 * fails by design. Whichever way that is settled, it is settled HERE first —
 * the assertion is what keeps the copies equal, and it cannot check a value it
 * cannot see.
 */
describe('The pinned Stripe API version', () => {
  const REPO = join(__dirname, '../../..');
  const SCRIPTS = ['scripts/provision-stripe.mjs', 'scripts/seed-plans.mjs'];

  it('1. **the scan reads the scripts it claims to check**', () => {
    // The vacuity guard. A path that stops resolving makes every assertion
    // below pass by reading nothing — and this file's whole job is reading.
    for (const script of SCRIPTS) {
      const source = readFileSync(join(REPO, script), 'utf8');

      expect(source.length).toBeGreaterThan(500);
      expect(source).toContain('new Stripe(');
    }
  });

  it('2. **every script pins the SAME version the service does**', () => {
    for (const script of SCRIPTS) {
      const source = readFileSync(join(REPO, script), 'utf8');
      const pinned = source.match(/apiVersion:\s*'([^']+)'/)?.[1];

      // Absent is a failure too: an unpinned script inherits whatever the
      // account default happens to be, which is the thing being prevented.
      expect(pinned).toBe(STRIPE_API_VERSION);
    }
  });

  it('3. **no other file writes the version**', () => {
    const files = repoFiles(
      'services/**/*.ts',
      'packages/**/*.ts',
      'apps/**/*.ts',
      'test/**/*.ts',
      'scripts',
    );
    expect(files.length).toBeGreaterThan(1000);

    expect(
      readListed(files)
        .filter(({ text }) => text.includes(STRIPE_API_VERSION))
        .map(({ path }) => path)
        .sort(),
    ).toEqual(['packages/contracts/src/configs/billing.config.ts', ...SCRIPTS]);
  });
});
