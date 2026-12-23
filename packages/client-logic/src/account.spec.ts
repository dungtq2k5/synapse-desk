import {
  deviceKind,
  genderOf,
  phoneNumberFrom,
  sessionName,
  signedOutElsewhere,
} from './account';

describe('phoneNumberFrom', () => {
  it.each([
    ['+44 7700 901234', '+447700901234'],
    ['+1 (555) 010-0100', '+15550100100'],
    ['+1234567', '+1234567'],
    ['+123456789012345', '+123456789012345'],
    ['+123456', null],
    ['+1234567890123456', null],
    ['07700 901234', null],
    ['+07700901234', null],
    ['call +447700901234', null],
    ['+447700901234x', null],
    ['', null],
  ])('%j → %j', (typed, number) => {
    expect(phoneNumberFrom(typed)).toBe(number);
  });
});

describe('a session', () => {
  it('goes by its given name, else its browser', () => {
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0) Firefox/131.0';
    expect(sessionName({ deviceName: 'Work laptop', userAgent })).toBe(
      'Work laptop',
    );
    expect(sessionName({ deviceName: null, userAgent })).toBe(
      'Firefox on Windows',
    );
  });

  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'phone'],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', 'phone'],
    ['SynapseDesk app (Android 16; Pixel 8)', 'phone'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'laptop'],
    ['Mozilla/5.0 (Windows NT 10.0)', 'desktop'],
  ])('%s is a %s', (userAgent, kind) => {
    expect(deviceKind(userAgent)).toBe(kind);
  });

  it.each([
    [0, 'No other devices were signed in.'],
    [1, 'You were signed out on 1 other device.'],
    [2, 'You were signed out on 2 other devices.'],
  ])('ending %i others says “%s”', (count, words) => {
    expect(signedOutElsewhere(count)).toBe(words);
  });
});

describe('genderOf', () => {
  it.each([
    ['FEMALE', 'FEMALE'],
    ['UNSPECIFIED', 'UNSPECIFIED'],
    ['SOMETHING_NEW', ''],
    [null, ''],
  ])('%j → %j', (value, gender) => {
    expect(genderOf(value)).toBe(gender);
  });
});
