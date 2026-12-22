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
 * the device's `localhost:3000`, `localhost:9199` (where the emulator's
 * upload URLs lead) and `localhost:8081` (Metro) at this machine
 * (`adb reverse`), opens the app on Metro's bundle, leaves the attachments
 * flow's files in the device's Downloads, signs the requester out everywhere
 * (so Security's list is short whatever the dev data holds), then runs every
 * flow in
 * `apps/mobile/maestro/` and exits with Maestro's code.
 *
 * A flow that needs the support team's side calls `HOOK_URL`, a server on
 * this machine for the run: `POST /agent-reply` assigns the requester's
 * newest ticket to the seed's admin, posts a reply as them, and answers with
 * its text. `POST /speak` plays a recorded sentence into the emulator's
 * microphone and answers once it's said; it needs an emulator, and
 * speech-service on `localhost:50256` for the words to come back.
 *
 *   npm run test:e2e:mobile
 */
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import {
  credentials,
  loadPackageDefinition,
  Metadata,
  type ClientWritableStream,
  type ServiceError,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import {
  DEMO_PASSWORD,
  seededActors,
  type Actor,
} from '../system/utils/seeded-actor';
import { REPO_ROOT } from '../system/utils/services';

const GATEWAY = 'http://localhost:3000';
/** Metro, as the device reaches it through `adb reverse`. */
const METRO = 'http://localhost:8081';
/** The app's id on the device. */
const APP_ID = 'com.synapsedesk.mobile';
/** Room for adb's answers: a screenshot runs past `execFileSync`'s 1 MB. */
const ADB_BUFFER = 64 * 1024 * 1024;
/** How long the first bundle may take, Metro's cache cleared included. */
const FIRST_SCREEN_MS = 120_000;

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

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether the app shows its first screen: sign-in, or a tab once signed in. */
function onFirstScreen(): boolean {
  try {
    const screen = execFileSync(
      'adb',
      ['exec-out', 'uiautomator', 'dump', '/dev/tty'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: ADB_BUFFER,
      },
    );
    return /resource-id="(?:[\w.]+:id\/)?(?:sign-in|tab-[\w-]+)"/.test(screen);
  } catch {
    // The dump fails while the screen is still changing; try again.
    return false;
  }
}

/**
 * Opens the app on Metro's bundle by URL, and waits for its first screen.
 *
 * Maestro's `launchApp` sends the launcher intent, on which the dev client
 * loads the last bundle it opened, but only one opened in the last 3 days
 * (expo-dev-launcher's `TIME_TO_REMOVE` in
 * `DevLauncherRecentlyOpenedAppsRegistry`); past that it shows its own
 * launcher instead. An emulator booted from a snapshot without saving keeps
 * no newer record than the snapshot's, so its first launch fails once the
 * snapshot is 3 days old. Opening the URL here loads the bundle whatever the
 * device remembers, and records it for the flows' launches.
 */
async function openOnMetro(): Promise<void> {
  const url = `exp+synapsedesk://expo-development-client/?url=${encodeURIComponent(METRO)}`;
  // Stopped first: the dev client crashes on a URL that reaches it with an
  // app already loaded ("App react context shouldn't be created before").
  execFileSync('adb', ['shell', 'am', 'force-stop', APP_ID], {
    stdio: 'ignore',
  });
  // Quoted: `adb shell` hands its words to the device's shell.
  execFileSync(
    'adb',
    [
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      `'${url}'`,
    ],
    { stdio: 'ignore' },
  );
  const deadline = Date.now() + FIRST_SCREEN_MS;
  while (Date.now() < deadline) {
    if (onFirstScreen()) return;
    await sleep(2_000);
  }
  const shot = join(
    mkdtempSync(join(tmpdir(), 'synapsedesk-flow-')),
    'first-screen.png',
  );
  writeFileSync(
    shot,
    execFileSync('adb', ['exec-out', 'screencap', '-p'], {
      maxBuffer: ADB_BUFFER,
    }),
  );
  // The dev client's own screens: its launcher, or its error page when the
  // bundle didn't load.
  const launcher = /expo\.modules\.devlauncher\.[\w.]*?(\w+Activity)/.exec(
    execFileSync('adb', ['shell', 'dumpsys', 'activity', 'activities'], {
      encoding: 'utf8',
      maxBuffer: ADB_BUFFER,
    })
      .split('\n')
      .filter((line) => line.includes('ResumedActivity'))
      .join(' '),
  )?.[1];
  throw new Error(
    launcher
      ? `The dev client did not load the bundle from ${METRO}: it shows its ${launcher} instead (screenshot: ${shot}).`
      : `The app's first screen (sign-in, or a tab) didn't show within ${FIRST_SCREEN_MS / 1000} s of opening ${url} (screenshot: ${shot}).`,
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

/** What `/speak` says: 16 kHz mono PCM, whose first sentence ends by `SAID_MS`. */
const SPEECH = join(REPO_ROOT, 'test/e2e-web/fixtures/en15.wav');
const SAID_MS = 6_000;

/**
 * The running emulator's gRPC address and token, from the file it writes when
 * it starts.
 *
 * @throws Error when the device is a phone, or the emulator offers no gRPC.
 */
function emulatorGrpc(): { address: string; token: string | undefined } {
  const serial = execFileSync('adb', ['get-serialno'], {
    encoding: 'utf8',
  }).trim();
  const console = /^emulator-(\d+)$/.exec(serial)?.[1];
  const folder = join(
    process.env.XDG_RUNTIME_DIR ?? join(homedir(), '.android'),
    'avd/running',
  );
  const files = console && existsSync(folder) ? readdirSync(folder) : [];
  for (const file of files.filter((name) => name.endsWith('.ini'))) {
    const text = readFileSync(join(folder, file), 'utf8');
    const read = (key: string) =>
      new RegExp(`^${key.replace('.', '\\.')}=(.+)$`, 'm').exec(text)?.[1];
    const port = read('grpc.port');
    if (read('port.serial') === console && port) {
      return { address: `localhost:${port}`, token: read('grpc.token') };
    }
  }
  throw new Error(
    `${serial} has no emulator gRPC, which speaks into its microphone: start one emulator with -grpc 8554.`,
  );
}

/** Says the clip's first sentence into the emulator's microphone. */
async function speak(): Promise<void> {
  const { address, token } = emulatorGrpc();
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    join(homedir(), 'Android/Sdk');
  const { android } = loadPackageDefinition(
    loadSync(join(sdk, 'emulator/lib/emulator_controller.proto')),
  ) as unknown as {
    android: {
      emulation: {
        control: {
          EmulatorController: new (
            address: string,
            channel: ReturnType<typeof credentials.createInsecure>,
          ) => {
            injectAudio: (
              metadata: Metadata,
              done: (error: ServiceError | null) => void,
            ) => ClientWritableStream<object>;
            close: () => void;
          };
        };
      };
    };
  };
  const client = new android.emulation.control.EmulatorController(
    address,
    credentials.createInsecure(),
  );
  const metadata = new Metadata();
  if (token) metadata.set('authorization', `Bearer ${token}`);
  // 16-bit samples after the WAV's 44-byte header, a tenth of a second each.
  const chunk = 3_200;
  const audio = readFileSync(SPEECH).subarray(44, 44 + (SAID_MS / 100) * chunk);
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = client.injectAudio(metadata, (error) =>
        error ? reject(error) : resolve(),
      );
      void (async () => {
        for (let at = 0; at < audio.length; at += chunk) {
          // The emulator reads at the microphone's pace; its queue holds 0.3 s.
          const room = stream.write({
            format: {
              samplingRate: 16_000,
              channels: 'Mono',
              format: 'AUD_FMT_S16',
            },
            audio: audio.subarray(at, at + chunk),
          });
          if (!room) {
            await new Promise<void>((next) =>
              stream.once('drain', () => next()),
            );
          }
        }
        stream.end();
      })();
    });
  } finally {
    client.close();
  }
}

/**
 * The support team's side, for the flows: a reply, as `admin`, on the
 * requester's newest ticket; and a voice (`speak`). Listens on a free port of
 * this machine.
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
    if (request.method === 'POST' && request.url === '/speak') {
      speak().then(
        () => response.writeHead(204).end(),
        (error: unknown) => {
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`speak hook: ${message}`);
          response.writeHead(500).end(message);
        },
      );
      return;
    }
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

  for (const port of ['tcp:3000', 'tcp:9199', 'tcp:8081']) {
    execFileSync('adb', ['reverse', port, port], { stdio: 'inherit' });
  }
  await openOnMetro();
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
