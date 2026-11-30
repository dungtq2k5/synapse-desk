import vm from 'node:vm';
import type { Config } from 'jest';
import baseConfig, { e2eCoverage } from '../../jest.config.base.ts';

/**
 * This suite needs Node's `--experimental-vm-modules`, and refuses to load
 * without it.
 *
 * The storage client's transport (`teeny-request`, and `gaxios` for resumable
 * uploads) loads `node-fetch` 3, which is ESM-only, with a dynamic `import()`
 * on every request. Jest runs a test file's code in a `vm` context, and Node
 * only lets that context run a dynamic `import()` when the flag is on. Without
 * it every request rejects and the client retries for up to ten minutes, so the
 * run stalls instead of failing. Hence this check, at config load.
 *
 * `npm run test:e2e:storage` passes the flag, and `test:e2e` and CI run that
 * script. `vm.SourceTextModule` exists only when the flag is on.
 */
if (!('SourceTextModule' in vm)) {
  throw new Error(
    "storage-service's e2e needs Node's --experimental-vm-modules: run `npm run test:e2e:storage`, or start Jest with `node --experimental-vm-modules`.",
  );
}

/**
 * The e2e layer at storage-service's boundary: a real Firebase Storage
 * EMULATOR and a real (test-index) Redis, no mocks between the test and what a
 * request actually does.
 *
 * "Real infra, no mocks" means something different here than for the other
 * services, because this one has no Postgres at all — the infra it needs
 * is the emulator plus Redis. Pointing tests at a real bucket would be the same
 * mistake as pointing them at the dev database, applied to cloud infra.
 */
const config: Config = {
  ...baseConfig,
  ...e2eCoverage('storage-service'),
  displayName: 'storage-service:e2e',
  testRegex: String.raw`\.e2e-spec\.ts$`,
  testPathIgnorePatterns: ['/node_modules/'],
  // Emulator round trips plus signing.
  testTimeout: 30_000,
  // The base list without `@faker-js`: under the flag, Jest loads a
  // `"type": "module"` package's `.js` as ESM, so faker is loaded as it ships
  // rather than transformed to CommonJS, which fails with
  // `exports is not defined`.
  transformIgnorePatterns: [
    'node_modules/(?!.*(@scure|otplib|@otplib|@noble|jose))',
  ],
};

export default config;
