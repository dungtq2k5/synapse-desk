import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** `check-mutmut-floor.mjs` against a written cicd-stats file. */
const CHECK = join(__dirname, 'check-mutmut-floor.mjs');

const EMPTY = {
  killed: 0,
  survived: 0,
  total: 100,
  no_tests: 0,
  skipped: 0,
  suspicious: 0,
  timeout: 0,
  check_was_interrupted_by_user: 0,
  segfault: 0,
};

const run = (stats: object, floor: string) => {
  const path = join(mkdtempSync(join(tmpdir(), 'mutmut-floor-')), 'stats.json');
  writeFileSync(path, JSON.stringify(stats));
  const result = spawnSync(process.execPath, [CHECK, path, floor], {
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
};

describe('check-mutmut-floor', () => {
  it('passes at the floor, counting timeouts and segfaults as detected', () => {
    const { status, output } = run(
      {
        ...EMPTY,
        killed: 70,
        timeout: 5,
        segfault: 5,
        survived: 10,
        no_tests: 5,
        suspicious: 5,
      },
      '80',
    );

    expect(status).toBe(0);
    expect(output).toBe(
      'Mutation score 80.00% (80 of 100 detected), floor 80%\n',
    );
  });

  it('fails under the floor, naming both numbers', () => {
    const { status, output } = run(
      { ...EMPTY, killed: 79, survived: 21 },
      '80',
    );

    expect(status).toBe(1);
    expect(output).toBe(
      'Mutation score 79.00% (79 of 100 detected), floor 80%: under the floor.\n',
    );
  });

  it('ignores mutants a filtered run never checked, and skipped ones', () => {
    const { status, output } = run(
      { ...EMPTY, total: 5000, skipped: 40, killed: 9, survived: 1 },
      '90',
    );

    expect(status).toBe(0);
    expect(output).toContain('90.00% (9 of 10 detected)');
  });

  it('fails a run that checked nothing', () => {
    const { status, output } = run(EMPTY, '0');

    expect(status).toBe(1);
    expect(output).toContain('records no checked mutant');
  });

  it('refuses a file that is not mutmut stats, and a missing floor', () => {
    expect(run({ killed: 1 }, '50')).toMatchObject({ status: 2 });
    expect(run({ ...EMPTY, killed: 1 }, 'eighty').status).toBe(2);
  });
});
