/**
 * @file The mobile app's Maestro flows on a device, against the running dev
 * stack, signed in as the demo seed's requester (`seededActors()`, as the web
 * e2e reads it).
 *
 * It starts nothing. Before it: the dev gateway on `localhost:3000`, Metro
 * (`npm start -w @synapsedesk/mobile`), the debug app installed on the one
 * device `adb` sees, and the demo seed (`.demo-seed/manifest.json`). It points
 * the device's `localhost:3000` at this machine (`adb reverse`), then runs
 * every flow in `apps/mobile/maestro/` and exits with Maestro's code.
 *
 *   npm run test:e2e:mobile
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DEMO_PASSWORD, seededActors } from '../system/utils/seeded-actor';
import { REPO_ROOT } from '../system/utils/services';

const GATEWAY = 'http://localhost:3000';

async function main(): Promise<number> {
  const health = await fetch(`${GATEWAY}/health`).catch((error: unknown) => {
    throw new Error(
      `The dev gateway at ${GATEWAY} didn't answer (${error instanceof Error ? error.message : String(error)}); start the stack first.`,
    );
  });
  if (!health.ok) {
    throw new Error(
      `The dev gateway at ${GATEWAY} answered ${health.status} to /health.`,
    );
  }

  execFileSync('adb', ['reverse', 'tcp:3000', 'tcp:3000'], {
    stdio: 'inherit',
  });
  const { requester } = await seededActors();

  const maestro = spawnSync(
    'maestro',
    [
      'test',
      '-e',
      `EMAIL=${requester.email}`,
      '-e',
      `PASSWORD=${DEMO_PASSWORD}`,
      join(REPO_ROOT, 'apps/mobile/maestro'),
    ],
    { stdio: 'inherit' },
  );
  if (maestro.error) throw maestro.error;
  return maestro.status ?? 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
