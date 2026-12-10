/**
 * @file The mobile app's Maestro flows on a device, against the running dev
 * stack, signed in as the demo seed's requester (`seededActors()`, as the web
 * e2e reads it).
 *
 * It starts nothing. Before it: the dev stack (the gateway on
 * `localhost:3000`, with auth, ticket, notification, storage, ingestion and
 * rag services, and the Storage emulator on `localhost:9199`), Metro
 * (`npm start -w @synapsedesk/mobile`), the debug app installed on the one
 * device `adb` sees, and the demo seed (`.demo-seed/manifest.json`). It points
 * the device's `localhost:3000` and `localhost:9199` (where the emulator's
 * upload URLs lead) at this machine (`adb reverse`), leaves the attachments
 * flow's files in the device's Downloads, signs the requester out everywhere
 * (so Security's list is short whatever the dev data holds), then runs every
 * flow in
 * `apps/mobile/maestro/` and exits with Maestro's code.
 *
 * A flow that needs the support team's side calls `HOOK_URL`, a server on
 * this machine for the run: `POST /agent-reply` assigns the requester's
 * newest ticket to the seed's admin, posts a reply as them, and answers with
 * its text.
 *
 *   npm run test:e2e:mobile
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  DEMO_PASSWORD,
  seededActors,
  type Actor,
} from '../system/utils/seeded-actor';
import { REPO_ROOT } from '../system/utils/services';

const GATEWAY = 'http://localhost:3000';

/** Where the attachments flow finds its files on the device. */
const DOWNLOADS = '/sdcard/Download';

/**
 * A PDF of `bytes` bytes: its signature (which the server's confirm checks)
 * and then padding inside a comment.
 */
function pdf(bytes: number): Buffer {
  const head = Buffer.from('%PDF-1.4\n%');
  return Buffer.concat([
    head,
    Buffer.alloc(bytes - head.length - 1, 'x'),
    Buffer.from('\n'),
  ]);
}

/**
 * Leaves the attachments flow's files in the device's Downloads, where
 * Android's file picker lists them: one within the limit and one over it.
 */
function pushFlowFiles(): void {
  const dir = mkdtempSync(join(tmpdir(), 'synapsedesk-flow-'));
  const files = {
    'flow-receipt.pdf': pdf(2048),
    'flow-scan.pdf': pdf(11 * 1024 * 1024 + 1),
  };
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body);
    execFileSync('adb', ['push', join(dir, name), `${DOWNLOADS}/${name}`], {
      stdio: 'inherit',
    });
  }
  // The picker lists what the media store knows.
  execFileSync(
    'adb',
    [
      'shell',
      'content',
      'call',
      '--method',
      'scan_volume',
      '--uri',
      'content://media',
      '--arg',
      'external_primary',
    ],
    { stdio: 'inherit' },
  );
}

/** Signs `actor` in over REST and returns the session's cookies, as a `Cookie` header. */
async function signIn(actor: Actor): Promise<string> {
  const response = await fetch(`${GATEWAY}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: actor.email,
      password: DEMO_PASSWORD,
      deviceName: 'test:e2e:mobile',
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Signing in ${actor.email} answered ${response.status}: ${await response.text()}`,
    );
  }
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

/**
 * Ends every session `actor` has, as the Security subflow's last step does, so
 * a run never depends on how many the dev data holds: Security lists them all
 * above "Sign out everywhere", and a long list outlasts the flow's scrolling.
 * Returns how many ended.
 */
async function signOutEverywhere(actor: Actor): Promise<number> {
  const answer = await call<{ revokedSessionCount: number }>(
    await signIn(actor),
    '/auth/logout/all',
    { method: 'POST' },
  );
  return answer.revokedSessionCount;
}

/** Calls the gateway with the cookies; throws with the body on any refusal. */
async function call<T>(
  cookie: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${GATEWAY}/api/v1${path}`, {
    ...init,
    headers: { cookie, 'content-type': 'application/json' },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} answered ${response.status}: ${body}`,
    );
  }
  return (JSON.parse(body) as { data: T }).data;
}

/**
 * The support team's side, for the flows: a reply, as `admin`, on the
 * requester's newest ticket. Listens on a free port of this machine.
 */
async function startHook(
  admin: Actor,
  requester: Actor,
): Promise<{
  url: string;
  close: () => void;
}> {
  const cookie = await signIn(admin);
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/agent-reply') {
      response.writeHead(404).end();
      return;
    }
    void (async () => {
      const list = await call<{
        items: { id: string; assignee: { id: string } | null }[];
      }>(
        cookie,
        `/tickets?authorId=${requester.id}&sortBy=createdAt&sortOrder=DESC&page=1&limit=1`,
      );
      const ticket = list.items[0];
      if (!ticket) throw new Error(`${requester.email} has no ticket`);
      const content = `Hi, this is the support team (${Date.now()}).`;
      // Only the requester and the assignee may post: the admin takes it
      // first, unless it's already theirs. A department is required, and ticket-service only checks it
      // exists: the seeded admin belongs to none.
      const departments = await call<{ items: { id: string }[] }>(
        cookie,
        '/departments?limit=1',
      );
      const department = departments.items[0];
      if (!department) throw new Error('The seeded tenant has no department');
      // A second reply in the same run finds it theirs already.
      if (ticket.assignee?.id !== admin.id) {
        await call(cookie, `/tickets/${ticket.id}/assign/self`, {
          method: 'POST',
          body: JSON.stringify({ departmentId: department.id }),
        });
      }
      await call(cookie, `/tickets/${ticket.id}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content, isInternalNote: false }),
      });
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ content }));
    })().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`agent-reply hook: ${message}`);
      response.writeHead(500).end(message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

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

  for (const port of ['tcp:3000', 'tcp:9199']) {
    execFileSync('adb', ['reverse', port, port], { stdio: 'inherit' });
  }
  pushFlowFiles();
  const { admin, requester } = await seededActors();
  const ended = await signOutEverywhere(requester);
  console.log(`Signed ${requester.email} out everywhere: ${ended} sessions.`);
  const hook = await startHook(admin, requester);

  try {
    // Asynchronous, so the hook can answer while Maestro runs.
    const code = await new Promise<number>((resolve, reject) => {
      const maestro = spawn(
        'maestro',
        [
          'test',
          '-e',
          `EMAIL=${requester.email}`,
          '-e',
          `PASSWORD=${DEMO_PASSWORD}`,
          '-e',
          `HOOK_URL=${hook.url}`,
          join(REPO_ROOT, 'apps/mobile/maestro'),
        ],
        { stdio: 'inherit' },
      );
      maestro.on('error', reject);
      maestro.on('exit', (status) => resolve(status ?? 1));
    });
    return code;
  } finally {
    hook.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
