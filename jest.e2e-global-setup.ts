import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * Every service e2e run starts from an empty broker: the suites' own
 * (`nats-test`), cleared of the streams, durables and backlog an earlier or
 * aborted run left, which would otherwise block or feed this one. Never the
 * dev stack's: `--broker=test` refuses its port.
 */
export default function resetTestBroker(): void {
  execFileSync(
    process.execPath,
    [join(__dirname, 'scripts/reset-jetstream.mjs'), '--broker=test'],
    { stdio: 'pipe' },
  );
}
