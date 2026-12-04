import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * `no-console.ts`, run for real: a child Jest over one fixture file, with the
 * guard as its only setup. A test fails or passes as a run reports it, which
 * is the property; the guard's own internals aren't the contract.
 */
describe('no-console', () => {
  const ROOT = join(__dirname, '../../..');
  const run = (env: NodeJS.ProcessEnv) => {
    const config = JSON.stringify({
      rootDir: join(__dirname, 'no-console-fixture'),
      testRegex: String.raw`\.fixture\.ts$`,
      setupFilesAfterEnv: [join(__dirname, 'no-console.ts')],
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: join(ROOT, 'tsconfig.json') }],
      },
    });
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        '--experimental-vm-modules',
        join(ROOT, 'node_modules/jest/bin/jest.js'),
        '--config',
        config,
        '--ci',
      ],
      { cwd: ROOT, encoding: 'utf8', env },
    );
    return { status, output: `${stdout}${stderr}` };
  };
  const withoutTestLogs = () => {
    const env = { ...process.env };
    delete env.TEST_LOGS;
    return env;
  };

  it('**a test that logs fails, naming the call; one that spies on its log passes**', () => {
    const { status, output } = run(withoutTestLogs());

    expect(status).toBe(1);
    // One failed, by name, and the other passed.
    expect(output).toMatch(/● logs/);
    expect(output).not.toMatch(/● spies on the log it expects/);
    expect(output).toMatch(/Tests:\s+1 failed, 1 passed, 2 total/);
    expect(output).toContain('console.warn: a stray warning');
    expect(output).not.toContain('an expected warning');
  }, 60_000);

  it('`TEST_LOGS=1` lets the output through and fails nothing', () => {
    const { status, output } = run({ ...withoutTestLogs(), TEST_LOGS: '1' });

    expect(status).toBe(0);
    expect(output).toContain('a stray warning');
  }, 60_000);
});
