import {
  isOrgStatus,
  ORG_STATUS_ACCESS,
  ORG_STATUS_TRANSITIONS,
  OrgAccess,
  ORGANIZATION_DOMAIN_PATTERN,
  OrgStatus,
  RESTRICTING_ORG_STATUSES,
  toOrgStatusCounts,
} from './organization.config';

describe('toOrgStatusCounts', () => {
  it('keeps counts keyed by known statuses and refuses an unknown one', () => {
    expect(toOrgStatusCounts({ ACTIVE: 3, FROZEN: 1 })).toEqual({
      [OrgStatus.ACTIVE]: 3,
      [OrgStatus.FROZEN]: 1,
    });
    expect(() => toOrgStatusCounts({ ARCHIVED: 2 })).toThrow("'ARCHIVED'");
  });
});

describe('organization lifecycle', () => {
  const statuses = Object.values(OrgStatus);

  it('knows a stored status this build has, and refuses any other', () => {
    for (const status of statuses) expect(isOrgStatus(status)).toBe(true);
    expect(isOrgStatus('active')).toBe(false);
    expect(isOrgStatus('DELETED')).toBe(false);
  });

  it('lets a user of every status sign in, so a refused one can be told why', () => {
    for (const status of statuses) {
      expect(ORG_STATUS_ACCESS[status]).toContain(OrgAccess.AUTH);
    }
  });

  it('calls restricting exactly the statuses that cannot change data', () => {
    const readOnly = statuses.filter(
      (status) => !ORG_STATUS_ACCESS[status].includes(OrgAccess.WRITE),
    );

    expect([...RESTRICTING_ORG_STATUSES].sort()).toEqual(readOnly.sort());
  });

  it('leaves every status a way out, never back to onboarding nor to itself', () => {
    for (const status of statuses) {
      const next = ORG_STATUS_TRANSITIONS[status];
      expect(next.length).toBeGreaterThan(0);
      expect(next).not.toContain(status);
      expect(next).not.toContain(OrgStatus.PENDING_ONBOARDING);
    }
    // Frozen for abuse must not slide back into read access.
    expect(ORG_STATUS_TRANSITIONS[OrgStatus.FROZEN]).not.toContain(
      OrgStatus.SUSPENDED_PAST_DUE,
    );
  });
});

describe('ORGANIZATION_DOMAIN_PATTERN', () => {
  it('takes lowercase ASCII hostnames with at least one dot', () => {
    for (const domain of [
      'acme.com',
      'a.io',
      'mail.a.io',
      'north-wind.health',
      'mail.acme.co.uk',
      'xn--mnchen-3ya.de',
    ]) {
      expect(ORGANIZATION_DOMAIN_PATTERN.test(domain)).toBe(true);
    }
  });

  it('refuses a bare label, edge hyphens, empty labels, case, and anything but ASCII', () => {
    for (const domain of [
      'acme',
      'acme.',
      '.acme.com',
      '-acme.com',
      'acme-.com',
      'acme.-com',
      'acme.com-',
      'acme..com',
      'ACME.COM',
      'acme com.io',
      'acme.c_m',
      'a_b.com',
      'münchen.de',
      'x@acme.com',
    ]) {
      expect(ORGANIZATION_DOMAIN_PATTERN.test(domain)).toBe(false);
    }
  });
});
