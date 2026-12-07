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
