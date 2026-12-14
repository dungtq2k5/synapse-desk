import { isRestrictingChange } from './document.contract';

describe('isRestrictingChange', () => {
  const scope = (
    over: Partial<{
      isOrganizationWide: boolean;
      departmentIds: string[];
      isDeleted: boolean;
    }> = {},
  ) => ({
    isOrganizationWide: false,
    departmentIds: ['billing', 'support'],
    isDeleted: false,
    ...over,
  });

  it('counts a delete as a restriction, and an undelete as none', () => {
    expect(isRestrictingChange(scope(), scope({ isDeleted: true }))).toBe(true);
    expect(isRestrictingChange(scope({ isDeleted: true }), scope())).toBe(
      false,
    );
  });

  it('counts organization-wide switched off as a restriction, and on as none', () => {
    expect(
      isRestrictingChange(scope({ isOrganizationWide: true }), scope()),
    ).toBe(true);
    expect(
      isRestrictingChange(scope(), scope({ isOrganizationWide: true })),
    ).toBe(false);
  });

  it('counts any department dropped as a restriction, even beside one added', () => {
    expect(
      isRestrictingChange(scope(), scope({ departmentIds: ['billing'] })),
    ).toBe(true);
    expect(
      isRestrictingChange(
        scope(),
        scope({ departmentIds: ['billing', 'sales'] }),
      ),
    ).toBe(true);
  });

  it('counts a change that only widens access as none', () => {
    expect(
      isRestrictingChange(
        scope(),
        scope({ departmentIds: ['billing', 'support', 'sales'] }),
      ),
    ).toBe(false);
    expect(isRestrictingChange(scope(), scope())).toBe(false);
  });
});
