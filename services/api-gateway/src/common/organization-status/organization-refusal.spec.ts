import {
  ORG_STATUS_ACCESS,
  OrgAccess,
  OrgStatus,
} from '@synapsedesk/contracts';
import { organizationRefusal } from './organization-refusal';

const GENERIC =
  'This workspace cannot perform that action in its current state.';

/** Every (status, access kind) pair the table refuses. */
const refusals = (Object.keys(ORG_STATUS_ACCESS) as OrgStatus[]).flatMap(
  (status) =>
    Object.values(OrgAccess)
      .filter((kind) => !ORG_STATUS_ACCESS[status].includes(kind))
      .map((kind) => [status, kind] as const),
);

describe('organizationRefusal, across the access table', () => {
  it('the table refuses something, so the walk below is not vacuous', () => {
    expect(refusals.length).toBeGreaterThan(0);
  });

  it.each(refusals)(
    '**%s refusing %s says why in its own sentence**, never the generic one',
    (status, kind) => {
      const refusal = organizationRefusal({ status, deleted: false }, kind);

      expect(refusal).not.toBeNull();
      expect(refusal?.message).not.toBe(GENERIC);
    },
  );

  it('an access kind the table allows is not refused', () => {
    for (const status of Object.keys(ORG_STATUS_ACCESS) as OrgStatus[]) {
      for (const kind of ORG_STATUS_ACCESS[status]) {
        expect(
          organizationRefusal({ status, deleted: false }, kind),
        ).toBeNull();
      }
    }
  });
});
