/**
 * @file Verify the precondition, clear the stores, build, start, wait.
 *
 * **The destructive reset is NOT here, and that follows the plan rather than
 * departing from it.** §6's pipeline is three commands —
 * `db:reset && seed:demo --apply && test:system` — so wiping the dev databases
 * belongs to whoever types the first one. An earlier version folded it into
 * this file, which made every invocation of the suite destroy four databases as
 * a side effect of running tests.
 *
 * What this file does instead is **seed** on top of whatever the wipe left, and
 * then check that the dataset is really there. A harness that silently ran
 * against an unseeded database would fail on an assertion about counts, three
 * steps in, for a reason nowhere near the cause.
 *
 * The other three stores it DOES clear, because `db:reset` cannot: Qdrant,
 * Redis and JetStream. See `stores.ts` for why that is not tidiness.
 */

import { execFile, execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { misdirectedPeers } from './peer-urls';
import { REPO_ROOT } from './services';
import {
  assertPortsFree,
  installReapers,
  reapPreviousRun,
  startStack,
  stopStack,
} from './stack';
import { assertManifestMatches, assertSeeded, isSeeded } from './seeded';
import { resetStores } from './stores';
import { startFakeStripe, stopFakeStripe, useFakeStripe } from './fake-stripe';

function run(command: string, args: string[]): void {
  execFileSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' });
}

/**
 * The same, without blocking this process: the fake Stripe answers from it,
 * and the plans seed calls the fake, so a synchronous child would wait on a
 * server that can't run until the child ends.
 */
async function runWhileServing(command: string, args: string[]): Promise<void> {
  const child = promisify(execFile)(command, args, {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
  });
  const { stdout, stderr } = await child;
  process.stdout.write(stdout);
  process.stderr.write(stderr);
}

export default async function globalSetup(): Promise<void> {
  installReapers();

  // Every service's output as a file, so a row can read what a service logged
  // (the web suite and CI name their own directory first).
  if (!process.env.SYSTEM_LOG_DIR) {
    process.env.SYSTEM_LOG_DIR = join(tmpdir(), 'synapsedesk-system-logs');
    rmSync(process.env.SYSTEM_LOG_DIR, { recursive: true, force: true });
  }

  // A run that was killed never reached teardown, and the PID table it left is
  // the only record of what it started. Reaping it first turns the common case
  // from "port 3000 is held" into nothing at all.
  await reapPreviousRun();

  // **Before anything expensive.** A port already held means a stale fleet, and
  // starting on top of one produces a stack where some services are this run's
  // and some are the last one's.
  await assertPortsFree();

  // Every service's peer addresses point at the ports this stack runs those
  // peers on. A wrong one doesn't fail a boot: the service starts, and its
  // calls to that peer fail one by one, logged and easily missed.
  const misdirected = misdirectedPeers();
  if (misdirected.length > 0) {
    throw new Error(
      `A service's .env points a peer at a port the stack doesn't run it on:\n${misdirected.map((line) => `  - ${line}`).join('\n')}`,
    );
  }

  // **Setup as well as teardown.** The state that breaks a run is the state the
  // PREVIOUS run left, and a previous run that was killed never reached its
  // teardown at all.
  await resetStores();

  // The build is what makes `start:prod` meaningful: every service's only other
  // run script is `nest start --watch`, and a watcher under a system test
  // restarts the service under test when an editor saves.
  run('npm', ['run', 'build']);

  // The dev databases get their schema the way production does, whatever state
  // they are in: idempotent, a no-op once current. It refuses a database
  // `prisma db push` built, naming `npm run db:reset`.
  run('npm', ['run', 'db:apply']);

  // **Stripe is the fake, for every service and seed this run starts.** Set
  // before the spawn, since a child reads its environment once; the plans
  // seed below reads the fake's catalog the same way.
  useFakeStripe();
  await startFakeStripe();

  // **The spawn itself is inside the guard**, because jest does NOT run
  // `globalTeardown` when `globalSetup` throws. An earlier version guarded only
  // what came after `startStack()` — with a comment claiming "everything after
  // the spawn" was covered, which was precisely inverted: `startStack` IS the
  // spawn, and its readiness timeout is this harness's single most likely
  // failure. Measured twice before the guard existed at all: a refusing seeder
  // left seven services running and every port held.
  //
  // `startStack` also reaps on its own timeout now, so this is defense in
  // depth: whichever line throws, the fleet is gone before jest is.
  try {
    await startStack();
    await ensureSeeded();
  } catch (error) {
    await stopStack();
    await stopFakeStripe();
    throw error;
  }
}

/**
 * Seeds only if the dataset is missing.
 *
 * **The demo seeder is ADDITIVE and says so** — *"a second run doubles the demo
 * and pushes the first run's tenants over their seat limits"* — so calling it
 * unconditionally works exactly once after a wipe and refuses forever after.
 * Checking first makes the harness re-runnable, which is the difference between
 * a suite somebody runs and one they run once.
 *
 * **Ordered after `startStack` and that ordering is forced.** Both seeders
 * refuse on an empty database with a message naming what is missing:
 *
 *   No rows in `subscription_plans`. Run `npm run plans:seed:apply` first
 *   No global system roles in `roles`. Start auth-service once …
 *
 * The permission catalog and the system roles are written by `DatabaseSeeder`
 * from `OnApplicationBootstrap`, and a reset leaves the tables empty. So the plan's
 * `db:reset && seed && test` pipeline cannot work in that order after a reset:
 * the seed has nothing to derive from until something has booted.
 */
async function ensureSeeded(): Promise<void> {
  if (!(await isSeeded())) {
    await runWhileServing('npm', ['run', 'plans:seed:apply']);
    await runWhileServing('npm', ['run', 'seed:demo:apply']);

    // A post-condition rather than a pre-condition: the seeders above either
    // wrote the dataset or failed loudly, and this turns "they ran" into "it
    // is there".
    await assertSeeded();
  }
  // Seeded or not by this run, the manifest the rows read must describe this
  // database.
  await assertManifestMatches();
}
