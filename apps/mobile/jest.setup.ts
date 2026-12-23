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

/** React Native's own mock of the text box lacks `setSelection`, which the real one has. */
jest.mock('react-native/Libraries/Components/TextInput/TextInput', () => {
  const mock = jest.requireActual<{
    default: { prototype: Record<string, unknown> };
  }>('@react-native/jest-preset/jest/mocks/TextInput');
  mock.default.prototype.setSelection = jest.fn();
  return mock;
});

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
  setNotificationHandler: jest.fn(),
}));

/**
 * The microphone's native module doesn't exist under Jest: `mockRecorder` is
 * the one recorder, writing `recording-1.m4a`. Recording is allowed unless a
 * test says otherwise.
 */
jest.mock('expo-audio', () => {
  const recorder = {
    uri: 'file:///cache/Audio/recording-1.m4a',
    prepareToRecordAsync: jest.fn(() => Promise.resolve()),
    record: jest.fn(),
    stop: jest.fn(() => Promise.resolve({ url: 'recording-1.m4a' })),
    getStatus: jest.fn(() => ({ metering: -160 })),
  };
  const allowed = { status: 'granted', granted: true, canAskAgain: true };
  return {
    ...jest.requireActual<object>('expo-audio/build/RecordingConstants'),
    PermissionStatus:
      jest.requireActual<Record<string, unknown>>('expo-modules-core')
        .PermissionStatus,
    useAudioRecorder: () => recorder,
    getRecordingPermissionsAsync: jest.fn(() => Promise.resolve(allowed)),
    requestRecordingPermissionsAsync: jest.fn(() => Promise.resolve(allowed)),
    mockRecorder: recorder,
  };
});

/** The splash's native module: nothing to hold up or hide under Jest. */
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: jest.fn(() => Promise.resolve()),
  hideAsync: jest.fn(() => Promise.resolve()),
}));

/**
 * The file system, as files in memory, empty for each test file: what the
 * app keeps on the phone (the theme, the push offer). `mockFiles` holds them.
 * An upload answers 200 unless a test says otherwise through `mockUpload`.
 */
jest.mock('expo-file-system', () => {
  const files = new Map<string, string>();
  const upload = jest.fn<Promise<{ status: number }>, unknown[]>(() =>
    Promise.resolve({ status: 200, body: '', headers: {} }),
  );
  class File {
    private readonly name: string;
    constructor(_directory: unknown, name: string) {
      this.name = name;
    }
    get exists() {
      return files.has(this.name);
    }
    create() {
      files.set(this.name, '');
    }
    textSync() {
      const text = files.get(this.name);
      if (text === undefined) throw new Error(`No file ${this.name}`);
      return text;
    }
    writeSync(text: string) {
      files.set(this.name, text);
    }
    upload(...args: unknown[]) {
      return upload(...args);
    }
  }
  return {
    File,
    Paths: { document: 'documents' },
    UploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
    mockFiles: files,
    mockUpload: upload,
  };
});
