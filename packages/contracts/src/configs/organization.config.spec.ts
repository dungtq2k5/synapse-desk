import { OrgStatus, toOrgStatusCounts } from './organization.config';

describe('toOrgStatusCounts', () => {
  it('keeps counts keyed by known statuses and refuses an unknown one', () => {
    expect(toOrgStatusCounts({ ACTIVE: 3, FROZEN: 1 })).toEqual({
      [OrgStatus.ACTIVE]: 3,
      [OrgStatus.FROZEN]: 1,
    });
    expect(() => toOrgStatusCounts({ ARCHIVED: 2 })).toThrow("'ARCHIVED'");
  });
});
