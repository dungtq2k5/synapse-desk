import {
  hasIdentity,
  isFullJwtPayload,
  systemContext,
  UNKNOWN_ORIGIN,
  type MaybeJwtPayload,
} from './identity.config';

describe('isFullJwtPayload', () => {
  const full: MaybeJwtPayload = {
    sub: 'user-1',
    organizationId: 'org-1',
    isSuperAdmin: false,
    departmentIds: [],
    permissionCodes: [],
    isEmailVerified: true,
  };

  it('takes a signed-in caller, even one holding no permissions', () => {
    expect(isFullJwtPayload(full)).toBe(true);
  });

  it('refuses a caller halfway through two-step sign-in, or missing a claim', () => {
    expect(isFullJwtPayload({ ...full, is2faPending: true })).toBe(false);
    expect(isFullJwtPayload({ ...full, permissionCodes: undefined })).toBe(
      false,
    );
    expect(isFullJwtPayload({ ...full, departmentIds: undefined })).toBe(false);
    expect(isFullJwtPayload(undefined)).toBe(false);
  });
});

describe('systemContext', () => {
  it('is a verified system caller with no identity and no authority', () => {
    // A job's bug must not run with more authority than any real user has.
    expect(systemContext('org-1')).toEqual({
      isSystem: true,
      sub: null,
      organizationId: 'org-1',
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: true,
      ip: '',
      userAgent: '',
    });
    expect(systemContext(null).organizationId).toBeNull();
  });

  it('has no identity, where a signed-in caller has one', () => {
    expect(hasIdentity(systemContext('org-1'))).toBe(false);
    expect(
      hasIdentity({
        ...systemContext('org-1'),
        isSystem: undefined,
        sub: 'user-1',
      }),
    ).toBe(true);
  });
});

describe('UNKNOWN_ORIGIN', () => {
  it('reads as an empty origin, as a job records, and cannot be changed', () => {
    expect(UNKNOWN_ORIGIN).toEqual({ ip: '', userAgent: '' });
    expect(Object.isFrozen(UNKNOWN_ORIGIN)).toBe(true);
  });
});
