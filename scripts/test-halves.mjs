/**
 * @file Runs the unit suite as its three halves, one after the other:
 * `test:web`, `test:mobile`, then `test:rest` (services, packages, scripts
 * and the harnesses' own units).
 *
 *   npm test [-- jest args…]
 *
 * **Through npm only.** Each half is spawned as `node <npm-cli> run …`, with
 * npm's own script path from `npm_execpath`, so nothing is looked up on
 * `PATH`. Run directly with `node`, that variable is unset and the script
 * says to use `npm test` instead.
 *
 * **One process per half, because one can't hold them all.** Each half runs
 * in-band (one process). The web's and the services' module graphs (Next,
 * React and jsdom; Nest) together peaked at 87% of Node's default heap without
 * coverage, and past it with coverage (CI run 47277212417). The mobile app's
 * (React Native) is a third, kept apart from the web's for the same margin.
 * The `//test` note in `package.json` has each half's measured peak.
 *
 * Extra arguments go to EVERY half, so `npm test -- tickets` filters each;
 * a half the filter leaves empty passes (`--passWithNoTests`). Every half
 * runs even when an earlier one fails, so one run reports all three; the exit
 * code is the first failure's.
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

for (const half of ['test:web', 'test:mobile', 'test:rest']) {
  const { status, signal } = spawnSync(
    process.execPath,
    [npm, 'run', '--silent', half, '--', ...args],
    { stdio: 'inherit' },
  );
  const code = status ?? (signal ? 1 : 0);
  if (code !== 0 && failed === 0) failed = code;
}

process.exit(failed);
