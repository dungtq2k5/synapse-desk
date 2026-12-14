import type { Config } from 'jest';
import nextJest from 'next/jest.js';
import { requireVmModules } from '../../jest.vm-modules.ts';

requireVmModules();

/**
 * The web's tests, compiled by Next's own SWC setup, so a test sees the code
 * the build sees. Components run in jsdom; a `*.spec.ts` under `src/server/`
 * sets `@jest-environment node` itself where it needs the server's globals.
 */
const createJestConfig = nextJest({ dir: import.meta.dirname });

const config: Config = {
  displayName: 'web',
  testEnvironment: 'jsdom',
  testRegex: String.raw`\.spec\.tsx?$`,
  setupFilesAfterEnv: [
    '<rootDir>/jest.setup.ts',
    // A console call during a test fails it; see the file.
    '<rootDir>/../../packages/testing/src/no-console.ts',
  ],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    // The suites' presign builder, from source: dependency-free, and the one
    // module of `packages/testing` the web's specs use.
    '^@synapsedesk/testing/upload$':
      '<rootDir>/../../packages/testing/src/upload.ts',
    // The shared packages from source, as every other project resolves them:
    // their built `dist/` is whatever was last built, so a spec here would test
    // old code after a source edit with no build in between. The API client
    // stays on its build: it is generated.
    '^@synapsedesk/contracts$':
      '<rootDir>/../../packages/contracts/src/index.ts',
    '^@synapsedesk/client-logic$':
      '<rootDir>/../../packages/client-logic/src/index.ts',
    // See src/test/firebase.ts.
    '^firebase/(app|auth)$': '<rootDir>/src/test/firebase.ts',
    // See src/test/next-themes.tsx.
    '^next-themes$': '<rootDir>/src/test/next-themes.tsx',
    // The two ESM-only packages imported by default: see src/test/esm/.
    '^(react-markdown|remark-gfm)$': '<rootDir>/src/test/esm/$1.cjs',
  },
  // The standalone build carries its own copy of this package's manifest.
  modulePathIgnorePatterns: ['<rootDir>/.next/'],
  // The API client resolves to its built `dist/`: instrumenting it (a 500 KB
  // generated file among them) is work no report shows, since only this
  // project's own files are reported.
  coveragePathIgnorePatterns: ['/node_modules/', '/packages/api-client/dist/'],
};

/**
 * Next's own transform list stands. The Markdown renderer, `remark-gfm` and
 * their unified/micromark dependencies ship as ES modules only, and under
 * `--experimental-vm-modules` (see `jest.vm-modules.ts`) Jest loads them as
 * shipped; compiling them to CommonJS breaks them (`exports is not defined`).
 */
export default createJestConfig(config);
