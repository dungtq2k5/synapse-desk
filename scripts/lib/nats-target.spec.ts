import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { brokerPorts, resolveBroker } from './nats-target.cjs';

/** `nats:reset` clears the broker it is told to, and never the other one. */
describe('the broker nats:reset clears', () => {
  const ports = { dev: 4222, test: 24222 };

  it('clears the e2e broker for --broker=test, whatever NATS_URL says', () => {
    expect(
      resolveBroker(
        ['--broker=test'],
        { NATS_URL: 'nats://localhost:4222' },
        ports,
      ),
    ).toBe('nats://localhost:24222');
  });

  it('clears the dev broker for --broker=dev, from NATS_URL or its port', () => {
    expect(resolveBroker(['--broker=dev'], {}, ports)).toBe(
      'nats://localhost:4222',
    );
    expect(
      resolveBroker(
        ['--broker=dev'],
        { NATS_URL: 'nats://127.0.0.1:4333' },
        ports,
      ),
    ).toBe('nats://127.0.0.1:4333');
  });

  it('**refuses to run with no broker named**', () => {
    expect(() => resolveBroker([], {}, ports)).toThrow(
      'Name the broker: --broker=dev (the dev stack) or --broker=test (the e2e suites)',
    );
    expect(() => resolveBroker(['--broker=prod'], {}, ports)).toThrow(
      "Unknown broker 'prod'",
    );
  });

  it('**refuses --broker=test when it would reach the dev broker’s port**', () => {
    expect(() =>
      resolveBroker(['--broker=test'], {}, { dev: 4222, test: 4222 }),
    ).toThrow(
      "--broker=test resolves to nats://localhost:4222, the dev stack's broker",
    );
  });

  it('**refuses --broker=dev when NATS_URL names the e2e broker**', () => {
    // A shell that sourced a service's `.env.test` carries that NATS_URL.
    expect(() =>
      resolveBroker(
        ['--broker=dev'],
        { NATS_URL: 'nats://localhost:24222' },
        ports,
      ),
    ).toThrow(
      "--broker=dev resolves to nats://localhost:24222, the e2e suites' broker",
    );
  });

  it('reads the ports from the environment, then the env files, then the defaults', () => {
    expect(
      brokerPorts({ NATS_TEST_PORT: '25000' }, ['NATS_PORT = 4300\n']),
    ).toEqual({
      dev: 4300,
      test: 25000,
    });
    expect(brokerPorts({}, [])).toEqual(ports);
  });

  it('the script stops before connecting when no broker is named', () => {
    let failure: { status?: number; stderr?: Buffer } = {};
    try {
      execFileSync(
        process.execPath,
        [join(__dirname, '../reset-jetstream.mjs')],
        {
          stdio: 'pipe',
        },
      );
    } catch (error) {
      failure = error as typeof failure;
    }

    expect(failure.status).toBe(1);
    expect(String(failure.stderr)).toContain('nats:reset: Name the broker');
  });
});
