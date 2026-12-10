import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The free tier REFERENCES the platform constants it shares rather than copying
 * them. Its numbers themselves are pinned in contracts'
 * `billing.config.spec.ts`; this reads the source, which a runtime row cannot.
 */
describe('The free tier', () => {
  it('2b. **…and REFERENCES them, rather than happening to equal them**', () => {
    // Measured: contracts' row 2 (`billing.config.spec.ts`) passes for a
    // re-inlined literal, because the literal and the constant are the same
    // number TODAY. That is exactly the staleness
    // hazard this work removed — the drift only appears when the constant moves,
    // which is the moment nobody is looking.
    //
    // No runtime assertion can tell "references" from "coincides", so this one
    // reads the source. Same shape as the other structural guards in this repo,
    // and the same reason: the property is about the code, not the values.
    const source = readFileSync(
      join(__dirname, '../../contracts/src/configs/billing.config.ts'),
      'utf8',
    );

    // The vacuity guard: a path that stops resolving, or a constant that gets
    // renamed, would otherwise make every check below pass over nothing.
    expect(source).toContain('export const FREE_TIER_ENTITLEMENTS');

    for (const constant of [
      'MAX_DOCUMENT_BYTES',
      'MAX_ATTACHMENT_BYTES',
      'MAX_DOCUMENTS_PER_TENANT',
      'MAX_ANALYTICS_RANGE_DAYS',
    ]) {
      expect(source).toMatch(new RegExp(`max\\w+:\\s*(BigInt\\()?${constant}`));
    }
  });
});
