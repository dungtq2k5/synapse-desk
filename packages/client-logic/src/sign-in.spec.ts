import {
  deviceName,
  EMAIL,
  manualKey,
  minutesFrom,
  signInStep,
} from './sign-in';

describe('signInStep', () => {
  const user = {} as never;

  it('reads each answer of a sign-in leg', () => {
    expect(signInStep({ requiresTwoFactor: false, user })).toEqual({
      kind: 'signed-in',
    });
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: true,
      }),
    ).toEqual({ kind: 'code', canRememberDevice: true });
    // A Super Admin's challenge can't remember the device.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'code', canRememberDevice: false });
    // Setup wins: there is no code to ask for yet.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: true,
      }),
    ).toEqual({ kind: 'setup', superAdmin: false });
    // Only a Super Admin's setup can't remember the device: their wording.
    expect(
      signInStep({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: false,
      }),
    ).toEqual({ kind: 'setup', superAdmin: true });
    const tenants = [{ organizationId: 'o', name: 'Northwind', slug: 'nw' }];
    expect(signInStep({ requiresTenantSelection: true, tenants })).toEqual({
      kind: 'tenant',
      tenants,
    });
  });
});

describe('EMAIL', () => {
  it.each([
    ['maya@acme.test', true],
    ['maya.chen@mail.acme.test', true],
    ['maya.acme.test', false],
    ['maya@acme@test', false],
    ['maya@acme', false],
    ['maya @acme.test', false],
    ['maya@acme..test', false],
    ['maya@acme.test.', false],
    ['maya@.acme.test', false],
    ['a b@acme.test', false],
    // A quoted local part: the server refuses it, so the field does too.
    ['"maya"@acme.test', false],
  ])('%s: %s', (address, valid) => {
    expect(EMAIL.test(address)).toBe(valid);
  });
});

describe('minutesFrom', () => {
  it('rounds Retry-After up to whole minutes, at least one', () => {
    expect(minutesFrom(0)).toBe(1);
    expect(minutesFrom(1)).toBe(1);
    expect(minutesFrom(60)).toBe(1);
    expect(minutesFrom(61)).toBe(2);
    expect(minutesFrom(900)).toBe(15);
  });
});

describe('manualKey', () => {
  it('is the secret in groups of four', () => {
    expect(
      manualKey('otpauth://totp/SynapseDesk:a?secret=JBSWY3DPEHPK3PXP'),
    ).toBe('JBSW Y3DP EHPK 3PXP');
    expect(
      manualKey('otpauth://totp/SynapseDesk:a?issuer=X&secret=JBSWY3DP#x'),
    ).toBe('JBSW Y3DP');
  });

  it('is empty when the URI has no secret', () => {
    expect(manualKey('otpauth://totp/SynapseDesk:a')).toBe('');
  });
});

describe('deviceName', () => {
  it('names the browser and system', () => {
    expect(
      deviceName(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36',
      ),
    ).toBe('Chrome on macOS');
    expect(
      deviceName(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0 Safari/537.36 Edg/141.0',
      ),
    ).toBe('Edge on Windows');
    expect(
      deviceName(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari on iOS');
    expect(
      deviceName(
        'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      ),
    ).toBe('Firefox on Linux');
    expect(deviceName('curl/8')).toBe('Browser');
  });

  it("names the app's own user agent", () => {
    expect(deviceName('SynapseDesk app (Android 16; Pixel 8)')).toBe(
      'SynapseDesk app on Android',
    );
    expect(deviceName('SynapseDesk app (Android)')).toBe(
      'SynapseDesk app on Android',
    );
  });
});
