import { EMAIL, manualKey, minutesFrom, signInStep } from './sign-in';

describe('signInStep', () => {
  it('reads each answer the gateway gives as the next step', () => {
    const tenants = [
      { organizationId: 'o1', name: 'Northwind', slug: 'northwind' },
    ];
    expect(signInStep({ requiresTenantSelection: true, tenants })).toEqual({
      kind: 'tenant',
      tenants,
    });
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: true,
      }),
    ).toEqual({ kind: 'setup', superAdmin: false });
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'setup', superAdmin: true });
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'code', canRememberDevice: false });
    expect(signInStep({ requiresTwoFactor: false, user: {} } as never)).toEqual(
      { kind: 'signed-in' },
    );
  });
});

describe('the sign-in helpers', () => {
  it('groups the setup key in fours', () => {
    expect(
      manualKey(
        'otpauth://totp/SynapseDesk:a%40b.test?secret=JBSWY3DPEHPK3PXP&issuer=SynapseDesk',
      ),
    ).toBe('JBSW Y3DP EHPK 3PXP');
    expect(manualKey('otpauth://totp/SynapseDesk:a')).toBe('');
  });

  it('rounds a wait up to whole minutes, at least one', () => {
    expect(minutesFrom(0)).toBe(1);
    expect(minutesFrom(61)).toBe(2);
  });

  it('takes a plausible email address only', () => {
    expect(EMAIL.test('maya@northwind.health')).toBe(true);
    expect(EMAIL.test('maya@northwind')).toBe(false);
  });
});
