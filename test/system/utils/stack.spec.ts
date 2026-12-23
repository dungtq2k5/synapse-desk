/**
 * @file The one failure of `startStack` that matters: the timeout path reaps;
 * and what counts as a service stopping cleanly.
 *
 * **This is `.spec.ts`, not `.system-spec.ts`, and the difference is where it
 * can run.** Every system spec executes with the fleet up and every port held —
 * a second `startStack` there fails on the port check, correctly. This test
 * needs the stack DOWN, spawns one fake service of its own, and runs under
 * `jest.unit.config.ts`, which has no `globalSetup`.
 *
 * **Why it exists at all**: `globalSetup` once guarded only what came after
 * `startStack()` — under a comment claiming "everything after the spawn" was
 * covered, which was inverted: `startStack` IS the spawn, and its readiness
 * timeout is the harness's single most likely failure. Measured twice before
 * any guard existed: seven services left running, every port held, and the
 * NEXT run failing on a port check with no indication of what had started
 * them.
 */

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';

// **Set before the import**, because `stack.ts` reads it at module load. The
// default PID file is deliberately at a fixed path so a killed run is findable
// by the next one — which is exactly what would let this test clobber a real
// harness run happening in another terminal.
const PID_FILE = join(tmpdir(), `synapsedesk-stack-spec-${process.pid}.json`);
process.env.SYNAPSEDESK_SYSTEM_PID_FILE = PID_FILE;

// The import COMES AFTER the env assignment above, and must: `stack.ts` reads
// the variable at module load. A formatter hoisting this to the top is the
// exact bug this placement prevents.
import { startStack, stopService, stopStack } from './stack';

// The ports below are under 32768, where Linux starts handing them to outgoing
// connections: one of those may hold any port above.

describe('startStack on the readiness-timeout path', () => {
  afterEach(() => rmSync(PID_FILE, { force: true }));

  it('**reaps what it spawned, and leaves no PID table**', async () => {
    // One fake service: spawns fine (`sleep`), never becomes ready. A
    // two-second deadline rather than the real 120 — injected, because a test
    // that waits two minutes is a test nobody keeps, and a test against a
    // copied `startStack` with a shorter constant guards the copy.
    //
    // The failure stops the fake Resend too, which says what it saw: a line
    // for a person reading a run's logs, asserted here instead of printed.
    const said = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      startStack({
        services: [
          {
            pkg: 'fake-service',
            dir: '.',
            port: 29_871,
            probe: { kind: 'http', path: '/never' },
            command: ['sleep', ['30']],
          },
        ],
        readyTimeoutMs: 2_000,
      }),
    ).rejects.toThrow(/fake-service never answered on 29871/);

    // The property: the failure cleaned up after itself. An empty or absent
    // table means the `sleep` was killed and nothing is left for
    // `reapPreviousRun` to find — the run that caused the mess is the run
    // that cleared it.
    expect(existsSync(PID_FILE)).toBe(false);
    expect(said).toHaveBeenCalledWith('Fake Resend: 0 sent, 0 refused.');
    said.mockRestore();
  }, 30_000);

  it('**a service that cannot spawn fails NOW, by name** — not as a timeout', async () => {
    // `child.pid === undefined` means the spawn itself failed — no process
    // exists, so nothing leaks. What silently continuing cost instead: a hole
    // in the PID table and two minutes of polling a port nothing was ever
    // going to bind, reported as "never answered on 29872" with an empty
    // output tail — blaming a service that was never started.
    await expect(
      startStack({
        services: [
          {
            pkg: 'unspawnable-service',
            dir: '.',
            port: 29_872,
            probe: { kind: 'http', path: '/never' },
            command: ['definitely-not-a-binary-x91', []],
          },
        ],
        readyTimeoutMs: 2_000,
      }),
    ).rejects.toThrow(/unspawnable-service did not spawn at all/);
  }, 30_000);

  it('**starts while another run holds the port its fake Resend once took**', async () => {
    // Two checkouts' `npm test` at once: the fake Resend took a fixed 12112,
    // and the second run failed with EADDRINUSE before any service spawned.
    const held = await holdPort(12_112);
    const said = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(
        startStack({
          services: [
            {
              pkg: 'fake-service',
              dir: '.',
              port: 29_873,
              probe: { kind: 'http', path: '/never' },
              command: ['sleep', ['30']],
            },
          ],
          readyTimeoutMs: 2_000,
        }),
      ).rejects.toThrow(/fake-service never answered on 29873/);
      expect(new URL(process.env.RESEND_BASE_URL!).port).not.toBe('12112');
    } finally {
      said.mockRestore();
      if (held) await new Promise((resolve) => held.close(resolve));
    }
  }, 30_000);
});

describe('how a service ends', () => {
  /** A service ready on `port` that does `onTerm` when it gets `SIGTERM`. */
  const fake = (pkg: string, port: number, onTerm: string, then = '') => ({
    pkg,
    dir: '.',
    port,
    probe: { kind: 'http' as const, path: '/' },
    command: [
      process.execPath,
      [
        '-e',
        `${onTerm}; require('node:http').createServer((q, r) => r.end()).listen(${port}); ${then}`,
      ],
    ] as [string, string[]],
  });
  const onTerm = (body: string) => `process.on('SIGTERM', () => { ${body} })`;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await stopStack(1_000);
    jest.restoreAllMocks();
  });

  it('**exit 0 on SIGTERM is the only clean end**: every other is named', async () => {
    await startStack({
      services: [
        fake('clean', 29_881, onTerm('process.exit(0)')),
        fake('no-handler', 29_882, ''),
        fake('exits-3', 29_883, onTerm('process.exit(3)')),
        fake('stuck', 29_884, onTerm('')),
        {
          ...fake('says-143', 29_889, onTerm('process.exit(143)')),
          cleanExit: 143,
        },
        { ...fake('not-143', 29_890, ''), cleanExit: 143 },
      ],
      readyTimeoutMs: 20_000,
    });

    await expect(stopStack(2_000)).resolves.toEqual([
      'no-handler was killed by SIGTERM when stopped',
      'exits-3 exited 3 when stopped',
      'stuck was still running 2 s after SIGTERM and had to be killed',
      'not-143 was killed by SIGTERM when stopped',
    ]);
    expect(existsSync(PID_FILE)).toBe(false);
    expect(existsSync(`${PID_FILE}.exits`)).toBe(false);
  }, 60_000);

  it('**a service that ended before anything stopped it is named**, exit 0 included', async () => {
    const dies = (code: number) =>
      `setTimeout(() => process.exit(${code}), 1500)`;
    await startStack({
      services: [
        fake('left', 29_885, '', dies(0)),
        fake('crashed', 29_886, '', dies(1)),
      ],
      readyTimeoutMs: 20_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    await expect(stopStack(2_000)).resolves.toEqual([
      'left ended before anything stopped it: it exited 0',
      'crashed ended before anything stopped it: it exited 1',
    ]);
  }, 60_000);

  it('stopping one service fails the same way, and teardown doesn’t say it twice', async () => {
    await startStack({
      services: [
        fake('clean', 29_887, onTerm('process.exit(0)')),
        fake('exits-3', 29_888, onTerm('process.exit(3)')),
      ],
      readyTimeoutMs: 20_000,
    });

    await expect(stopService('clean')).resolves.toBeUndefined();
    await expect(stopService('exits-3')).rejects.toThrow(
      'exits-3 exited 3 when stopped',
    );
    await expect(stopStack(2_000)).resolves.toEqual([]);
  }, 60_000);
});

/** Listens on `port` as another run would, unless something already does. */
async function holdPort(port: number): Promise<Server | undefined> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) =>
      error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error),
    );
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}
