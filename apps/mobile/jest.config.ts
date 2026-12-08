import type { Config } from 'jest';
import { requireVmModules } from '../../jest.vm-modules.ts';

requireVmModules();

// One zone for every run, away from UTC and without daylight saving, so a
// rule about the phone's local time fails on a UTC machine (CI) as it does
// anywhere else. Set before any test starts: a test sees a copy of the
// environment, and changing it there moves nothing.
process.env.TZ = 'Asia/Ho_Chi_Minh';

/**
 * The app's tests, on `jest-expo`'s Android preset: Babel through Expo's own
 * preset, React Native mocked as Expo mocks it. The shared packages map to
 * their source, as in every other project, and every test's gateway is
 * `http://gateway.test` (`jest.setup.ts`).
 */
const config: Config = {
  displayName: 'mobile',
  preset: 'jest-expo/android',
  testMatch: ['<rootDir>/src/**/*.spec.{ts,tsx}'],
  setupFilesAfterEnv: [
    '<rootDir>/jest.setup.ts',
    '<rootDir>/../../packages/testing/src/no-console.ts',
  ],
  // jest-expo's documented list, plus the two UI libraries that ship JSX
  // untranspiled: React Native Reusables' primitives and the icons.
  transformIgnorePatterns: [
    String.raw`/node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@rn-primitives/.*|lucide-react-native|react-native-svg)`,
  ],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@synapsedesk/api-client$':
      '<rootDir>/../../packages/api-client/src/index.ts',
    '^@synapsedesk/client-logic$':
      '<rootDir>/../../packages/client-logic/src/index.ts',
    '^@synapsedesk/contracts$':
      '<rootDir>/../../packages/contracts/src/index.ts',
  },
};

export default config;
