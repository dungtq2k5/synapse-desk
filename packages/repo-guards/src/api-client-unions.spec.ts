import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OVER_LIMIT_DIMENSIONS, OrgStatus } from '@synapsedesk/contracts';

/**
 * api-client's hand-kept unions match contracts.
 *
 * `ApiError` reads `details.organizationStatus` and `details.overLimit`, which
 * the generated client doesn't type, and api-client doesn't depend on
 * contracts — so the two vocabularies are written there by hand. Read as text
 * so this fails on a drift, not on a broken import.
 */
describe("api-client's hand-kept unions follow contracts", () => {
  const source = readFileSync(
    join(__dirname, '../../api-client/src/api-error.ts'),
    'utf8',
  );

  /** The quoted members of the first match of `pattern`'s group. */
  const membersOf = (pattern: RegExp): string[] =>
    [...(pattern.exec(source)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map(
      ([, member]) => member,
    );

  it('ORGANIZATION_STATUSES is OrgStatus', () => {
    expect(
      membersOf(/export const ORGANIZATION_STATUSES = \[([^\]]*)\]/),
    ).toEqual(Object.values(OrgStatus));
  });

  it("OverLimit's dimension is OVER_LIMIT_DIMENSIONS", () => {
    expect(membersOf(/dimension: ([^;]*);/)).toEqual([
      ...OVER_LIMIT_DIMENSIONS,
    ]);
  });

  it('…and the scan finds both lists (the floor)', () => {
    expect(
      membersOf(/export const ORGANIZATION_STATUSES = \[([^\]]*)\]/),
    ).toHaveLength(4);
    expect(membersOf(/dimension: ([^;]*);/)).toHaveLength(3);
  });
});
