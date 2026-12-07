/**
 * Every test's gateway: a fixed origin rather than the app config's, so a
 * request's URL is known.
 */
jest.mock('@/lib/gateway', () => ({ GATEWAY_URL: 'http://gateway.test' }));

/** The keyboard library's own mock: its native module doesn't exist under Jest. */
jest.mock('react-native-keyboard-controller', () =>
  jest.requireActual<object>('react-native-keyboard-controller/jest'),
);
