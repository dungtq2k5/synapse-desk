#!/usr/bin/env node
/**
 * Fails a mutmut run whose score is under its floor: mutmut has no break
 * threshold of its own, unlike Stryker's `thresholds.break`.
 *
 *   node scripts/check-mutmut-floor.mjs <mutmut-cicd-stats.json> <floor>
 *
 * The score is Stryker's: detected / (detected + undetected), where detected is
 * killed, timeout and segfault, and undetected is survived, no_tests and
 * suspicious. Mutants a filtered run never checked are in no bucket and count
 * for nothing; a run that checked none fails rather than passing at 0 of 0.
 */
import { readFileSync } from 'node:fs';

const [path, floorArg] = process.argv.slice(2);
const floor = Number(floorArg);
if (!path || floorArg === undefined || !Number.isFinite(floor)) {
  console.error(
    'Usage: check-mutmut-floor.mjs <mutmut-cicd-stats.json> <floor>',
  );
  process.exit(2);
}

const stats = JSON.parse(readFileSync(path, 'utf8'));
const count = (key) => {
  if (!Number.isInteger(stats[key])) {
    console.error(
      `${path} has no count for "${key}"; is it mutmut's cicd stats?`,
    );
    process.exit(2);
  }
  return stats[key];
};
const detected = count('killed') + count('timeout') + count('segfault');
const undetected = count('survived') + count('no_tests') + count('suspicious');
const checked = detected + undetected;

if (checked === 0) {
  console.error(`${path} records no checked mutant: the run tested nothing.`);
  process.exit(1);
}

const score = (100 * detected) / checked;
const line = `Mutation score ${score.toFixed(2)}% (${detected} of ${checked} detected), floor ${floor}%`;
if (score < floor) {
  console.error(`${line}: under the floor.`);
  process.exit(1);
}
console.log(line);
