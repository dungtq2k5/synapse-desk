import {
  readListed,
  type RepoFile,
  repoFiles,
} from '@synapsedesk/testing/repo-files';

/**
 * Scans FROM the code TOWARD the rule: every size comparison against a resolved
 * limit goes through `exceedsLimit`.
 *
 * `limits.spec.ts` proves the guard refuses a `NaN` ceiling. It cannot prove
 * anyone CALLS it — a site that quietly returns to a bare `>` is back to the
 * silent-unlimited failure with every one of those tests still green. The
 * direction matters: scanning from a registry of known call sites would only
 * catch a site that was renamed, never one that was rewritten.
 */
describe('Size comparisons go through the guard', () => {
  const SERVICES = [
    'services/api-gateway/src',
    'services/auth-service/src',
    'services/ingestion-service/src',
    'services/storage-service/src',
    'services/ticket-service/src',
    'services/notification-service/src',
  ];

  /**
   * A comparison of some measured quantity against a resolved ceiling.
   *
   * Deliberately shaped to the NAMES rather than to the types: what makes a
   * comparison dangerous is that the right-hand side arrived through a `min()`
   * over layers, and that is legible in `…Limit`, `…Bytes`, `max…` far more
   * reliably than in any type.
   */
  const DANGEROUS =
    /(?:^|[\s(!])([A-Za-z_][A-Za-z0-9_.]*(?:[sS]izeBytes|[bB]ytes|\.length))\s*>=?\s*([A-Za-z_][A-Za-z0-9_.]*(?:Limit|LimitBytes|maxBytes|maxSizeBytes|maxPerMessage|MAX_[A-Z_]+))/;

  /**
   * A bare comparison against the seat grant, on either side. Tested on the
   * whole file, since Prettier puts the count and the ceiling on two lines.
   * `=>` is not a comparison.
   */
  const BARE_SEATS =
    /(?<!=)[<>]=?\s*[A-Za-z_.]*maxAgentSeats\b|maxAgentSeats\s*[<>]/;

  /**
   * Comparisons that are NOT a tenant limit check.
   *
   * Each is a bare comparison whose right-hand side is a compile-time constant
   * that no composition can turn into `NaN`. They are listed rather than
   * pattern-matched so that adding one is a decision somebody made.
   */
  const SANCTIONED = new Set<string>([
    'services/api-gateway/src/modules/ingestion-jobs/ingestion-job.mapper.ts',
  ]);

  const sources = (): RepoFile[] =>
    readListed(
      repoFiles(...SERVICES).filter(
        (file) =>
          file.endsWith('.ts') &&
          !file.split('/').pop()!.includes('.spec.') &&
          !/\/(generated|node_modules)\//.test(file),
      ),
    );

  it('1. **the scan reads a real corpus**', () => {
    // The vacuity guard, and the reason it is test 1. A scan over zero files
    // reports exactly what a clean repo reports, so without a floor here every
    // assertion below passes the moment a path goes wrong. Three variants of
    // this shape have now appeared in this project — an empty match set, an
    // empty file list, and a test run that compiled nothing. All three pass by
    // finding nothing.
    const files = sources();

    expect(files.length).toBeGreaterThan(200);
    expect(files.some(({ path }) => path.includes('messages.service.ts'))).toBe(
      true,
    );
  });

  it('2. **no service compares a size against a limit with a bare `>`**', () => {
    const offenders: string[] = [];

    for (const { path: relative, text } of sources()) {
      if (SANCTIONED.has(relative)) continue;

      const lines = text.split('\n');
      lines.forEach((line, index) => {
        if (DANGEROUS.test(line)) {
          offenders.push(`${relative}:${index + 1} — ${line.trim()}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });

  it('2b. **no service compares seats with a bare operator**', () => {
    const files = sources().filter(({ text }) =>
      text.includes('maxAgentSeats'),
    );

    // The floor: the invitation, user and plan services all read the grant.
    expect(files.length).toBeGreaterThan(5);
    expect(
      files.filter(({ text }) => BARE_SEATS.test(text)).map(({ path }) => path),
    ).toEqual([]);
  });

  it('3. and the sanctioned list has not gone stale', () => {
    // A sanctioned path that no longer exists is a reader being told a rule has
    // an exception it does not have.
    const all = sources().map(({ path }) => path);

    for (const sanctioned of SANCTIONED) {
      expect(all).toContain(sanctioned);
    }
  });

  it('4. **the pattern actually fires** — proven on the code it is written for', () => {
    // Without this the suite is one bad regex away from being decorative:
    // test 2 passes for a pattern that matches nothing at all, which is the
    // same vacuity as an empty corpus wearing different clothes.
    expect(DANGEROUS.test('if (request.sizeBytes > sizeLimitBytes) {')).toBe(
      true,
    );
    expect(DANGEROUS.test('if (file.sizeBytes > limits.maxBytes) {')).toBe(
      true,
    );
    expect(
      DANGEROUS.test('if (uploads.length >= limits.maxPerMessage) {'),
    ).toBe(true);
    expect(
      DANGEROUS.test('if (request.sizeBytes > policy.maxSizeBytes) {'),
    ).toBe(true);
    expect(
      BARE_SEATS.test('seatsInUse(tx, id)) >=\n  organization.maxAgentSeats'),
    ).toBe(true);
    expect(BARE_SEATS.test('if (seatsInUse <= plan.maxAgentSeats) {')).toBe(
      true,
    );
    expect(BARE_SEATS.test('if (org.maxAgentSeats < used) {')).toBe(true);
    // …and does NOT fire on the guarded form that replaced them.
    expect(BARE_SEATS.test('exceedsLimit(used + 1, org.maxAgentSeats)')).toBe(
      false,
    );
    expect(BARE_SEATS.test('(org) => org.maxAgentSeats')).toBe(false);
    expect(
      DANGEROUS.test('if (exceedsLimit(request.sizeBytes, sizeLimitBytes)) {'),
    ).toBe(false);
  });
});
