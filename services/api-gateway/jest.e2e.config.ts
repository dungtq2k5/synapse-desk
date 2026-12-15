import type { Config } from 'jest';
// Explicit `.ts` extension: jest loads this config through native ESM
// resolution, which does not do extensionless lookups.
import baseConfig, { e2eCoverage } from '../../jest.config.base.ts';

/**
 * The e2e layer: the real Nest HTTP stack (guards, pipes, filters,
 * interceptors, cookie parsing, the response envelope) with the gRPC clients
 * stubbed.
 *
 * The gateway owns no database, so what it can prove on its own is the HTTP
 * boundary — and it proves that deterministically only if auth-service is NOT
 * in the loop. See test/utils/grpc-stub.ts.
 */
const config: Config = {
  ...baseConfig,
  ...e2eCoverage('api-gateway'),
  // ts-jest, PLUS the swagger plugin. REDECLARED rather than spread-and-patched:
  // `transform` is a nested object, so `...baseConfig` copies the reference and
  // mutating it would add the transformer to every other workspace's runs too.
  transform: {
    '^.+\\.(t|j|mj)s$': [
      'ts-jest',
      {
        tsconfig: '<rootDir>/tsconfig.json',
        astTransformers: {
          before: ['<rootDir>/jest.swagger-transform.cjs'],
        },
      },
    ],
  },
  displayName: 'api-gateway:e2e',
  testRegex: String.raw`\.e2e-spec\.ts$`,
  testPathIgnorePatterns: ['/node_modules/'],
  testTimeout: 30_000,
  // Starts each run on an empty e2e broker (`nats-test`).
  globalSetup: '<rootDir>/../../jest.e2e-global-setup.ts',
  setupFilesAfterEnv: [
    '<rootDir>/test/fail-open.setup.ts',
    // A console call during a test fails it, as in the unit suites.
    '<rootDir>/../../packages/testing/src/no-console.ts',
  ],
};

export default config;
