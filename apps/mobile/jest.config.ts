import type { Config } from 'jest';
import { requireVmModules } from '../../jest.vm-modules.ts';

requireVmModules();

/**
 * The app's tests, on `jest-expo`'s Android preset: Babel through Expo's own
 * preset, React Native mocked as Expo mocks it. `@synapsedesk/contracts` maps to
 * its source, as in every other project.
 */
const config: Config = {
  displayName: 'mobile',
  preset: 'jest-expo/android',
  testMatch: ['<rootDir>/src/**/*.spec.{ts,tsx}'],
  setupFilesAfterEnv: ['<rootDir>/../../packages/testing/src/no-console.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@synapsedesk/contracts$':
      '<rootDir>/../../packages/contracts/src/index.ts',
  },
};

export default config;
