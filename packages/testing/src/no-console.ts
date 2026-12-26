import { format } from 'node:util';

/**
 * Fails a test that writes to the console, naming the call: test output is
 * results, not logs.
 *
 * `console.error`, `console.warn` and `console.log` are recorded instead of
 * printed, and the test that made them fails in its `afterEach` (a call
 * outside any test fails the file's `afterAll`). jsdom's "Not implemented"
 * and React's warnings arrive through `console.error`, so they fail here too.
 *
 * **A test that expects a log spies on it and asserts it**, which also keeps
 * it quiet: `jest.spyOn(console, 'warn').mockImplementation(() => {})`
 * replaces this recorder for as long as the spy lives.
 *
 * `TEST_LOGS=1` lets everything through and fails nothing, as it does for
 * Nest's logger (`quiet-logs.ts`).
 *
 * Wired into every `npm test` project and every e2e suite (`setupFilesAfterEnv`).
 *
 * @example TEST_LOGS=1 npm run test:services -- tickets
 */
if (process.env.TEST_LOGS !== '1') {
  const calls: string[] = [];

  for (const method of ['error', 'warn', 'log'] as const) {
    console[method] = (...args: unknown[]) => {
      calls.push(`console.${method}: ${format(...args).split('\n')[0]}`);
    };
  }

  const fail = (where: string) => {
    if (calls.length === 0) return;
    const made = calls.splice(0);
    throw new Error(
      `${where} wrote to the console (fix it at its source, or spy on it and assert it; TEST_LOGS=1 shows it):\n  ${made.join('\n  ')}`,
    );
  };

  afterEach(() => fail('This test'));
  afterAll(() => fail('This file, outside any test,'));
}
