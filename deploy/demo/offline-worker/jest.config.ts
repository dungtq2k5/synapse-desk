import type { Config } from 'jest';

/** The offline Worker's decision, run in Node, which has `Request` and `Response`. */
const config: Config = {
  displayName: 'offline-worker',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/**/*.spec.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { isolatedModules: true }] },
  // A console call during a test fails it, as in every `npm test` project.
  setupFilesAfterEnv: ['<rootDir>/../../../packages/testing/src/no-console.ts'],
};

export default config;
