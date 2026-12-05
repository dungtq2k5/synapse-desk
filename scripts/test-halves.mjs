/**
 * @file Runs the unit suite as its two halves, one after the other:
 * `test:apps` (the web), then `test:rest` (services, packages, scripts and
 * the harnesses' own units).
 *
 *   npm test [-- jest args…]
 *
 * **Through npm only.** Each half is spawned as `node <npm-cli> run …`, with
 * npm's own script path from `npm_execpath`, so nothing is looked up on
 * `PATH`. Run directly with `node`, that variable is unset and the script
 * says to use `npm test` instead.
 *
 * **Two processes, because one can't hold both.** Each half runs in-band
 * (one process), and the two module graphs (Next, React and jsdom; Nest)
 * together peaked at 87% of Node's default heap without coverage, and past it
 * with coverage (CI run 47277212417). Apart, each half leaves a wide margin;
 * the `//test` note in `package.json` has the measurements.
 *
 * Extra arguments go to BOTH halves, so `npm test -- tickets` filters each;
 * a half the filter leaves empty passes (`--passWithNoTests`). The second
 * half runs even when the first fails, so one run reports both; the exit code
 * is the first failure's.
 */

import { spawnSync } from 'node:child_process';

const npm = process.env.npm_execpath;
if (!npm) {
  console.error(
    'scripts/test-halves.mjs runs through npm: use `npm test` (or `npm run test:cov`).',
  );
  process.exit(1);
}

const args = process.argv.slice(2);
let failed = 0;

for (const half of ['test:apps', 'test:rest']) {
  const { status, signal } = spawnSync(
    process.execPath,
    [npm, 'run', '--silent', half, '--', ...args],
    { stdio: 'inherit' },
  );
  const code = status ?? (signal ? 1 : 0);
  if (code !== 0 && failed === 0) failed = code;
}

process.exit(failed);
