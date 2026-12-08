/**
 * Every test's gateway, web and Firebase project: fixed values rather than
 * the app config's, so a request's URL is known.
 */
jest.mock('@/lib/gateway', () => ({
  GATEWAY_URL: 'http://gateway.test',
  WEB_URL: 'http://web.test',
  FIREBASE: {
    projectId: 'synapsedesk-test',
    apiKey: 'test-api-key',
    webClientId: 'web-client.apps.googleusercontent.com',
  },
}));

/** The keyboard library's own mock: its native module doesn't exist under Jest. */
jest.mock('react-native-keyboard-controller', () =>
  jest.requireActual<object>('react-native-keyboard-controller/jest'),
);

/**
 * Notifications' native module doesn't exist under Jest either. By default
 * nothing is allowed and nothing was tapped; a test sets what it needs.
 */
jest.mock('expo-notifications', () => ({
  getPermissionsAsync: jest.fn(() =>
    Promise.resolve({ granted: false, canAskAgain: false }),
  ),
  requestPermissionsAsync: jest.fn(),
  getDevicePushTokenAsync: jest.fn(),
  addPushTokenListener: jest.fn(() => ({ remove: jest.fn() })),
  useLastNotificationResponse: jest.fn(() => null),
  clearLastNotificationResponseAsync: jest.fn(() => Promise.resolve()),
  unregisterForNotificationsAsync: jest.fn(() => Promise.resolve()),
}));
