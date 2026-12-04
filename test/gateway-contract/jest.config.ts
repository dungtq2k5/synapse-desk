import vm from 'node:vm';
import type { Config } from 'jest';

// The root's `jest.vm-modules.ts` check, inline: this config is in the root
// typecheck, which refuses the `.ts` import extension the other configs use.
if (!('SourceTextModule' in vm)) {
  throw new Error(
    "Jest here needs Node's --experimental-vm-modules: run it through `npm run test:contract`.",
  );
}

/**
 * The gateway contract harness.
 *
 * **Not a `--projects` member**, for the reason `test/system/jest.config.ts`
 * gives about itself: `npm test` must stay runnable on a machine with nothing
 * started, and this one pulls two containers and starts a gateway process.
 *
 * `maxWorkers: 1` because the rows share one started gateway and one pair of
 * containers. Two CONCURRENT invocations of the whole suite are a different
 * thing and must work — every port here is ephemeral and every container is
 * this run's own, which `global-teardown.ts` asserts.
 */
const config: Config = {
  displayName: 'gateway-contract',
  rootDir: '.',
  testEnvironment: 'node',
  testRegex: String.raw`\.contract-spec\.ts$`,
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
  moduleNameMapper: {
    '^@synapsedesk/contracts$':
      '<rootDir>/../../packages/contracts/src/index.ts',
    '^@synapsedesk/core$': '<rootDir>/../../packages/core/src/index.ts',
    '^@synapsedesk/nest-common$':
      '<rootDir>/../../packages/nest-common/src/index.ts',
    '^@synapsedesk/testing/(.*)$': '<rootDir>/../../packages/testing/src/$1',
    '^@synapsedesk/grpc-proto$':
      '<rootDir>/../../packages/grpc-proto/src/index.ts',
    '^@synapsedesk/grpc-proto/(.*)$':
      '<rootDir>/../../packages/grpc-proto/src/$1',
  },
  globalSetup: '<rootDir>/utils/global-setup.ts',
  setupFilesAfterEnv: [
    '<rootDir>/utils/fail-open.setup.ts',
    '<rootDir>/utils/teardown.setup.ts',
  ],
  globalTeardown: '<rootDir>/utils/global-teardown.ts',
  maxWorkers: 1,
  testTimeout: 60_000,
};

export default config;
