/**
 * @file Runs the unit suite as its five halves, one after the other:
 * `test:web`, `test:mobile`, `test:gateway`, `test:services` (every other
 * service), then `test:rest` (packages, scripts and the harnesses' own units).
 *
 *   npm test [-- jest args…]
 *
 * **Through npm only.** Each half is spawned as `node <npm-cli> run …`, with
 * npm's own script path from `npm_execpath`, so nothing is looked up on
 * `PATH`. Run directly with `node`, that variable is unset and the script
 * says to use `npm test` instead.
 *
 * **One process per half, because one can't hold them all.** Each half runs
 * in-band (one process), and Jest keeps a few MB of every suite it has run, so
 * a half's heap grows with its number of suites until Node's default limit
 * ends it. The `//test` note in `package.json` has each half's measured peak.
 *
 * Extra arguments go to EVERY half, so `npm test -- tickets` filters each;
 * a half the filter leaves empty passes (`--passWithNoTests`). Every half
 * runs even when an earlier one fails, so one run reports all five; the exit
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

for (const half of [
  'test:web',
  'test:mobile',
  'test:gateway',
  'test:services',
  'test:rest',
]) {
  const { status, signal } = spawnSync(
    process.execPath,
    [npm, 'run', '--silent', half, '--', ...args],
    { stdio: 'inherit' },
  );
  const code = status ?? (signal ? 1 : 0);
  if (code !== 0 && failed === 0) failed = code;
}

process.exit(failed);
