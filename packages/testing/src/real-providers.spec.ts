import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envDocumentedKeys, parseEnvFile } from './env-file';
import { readRepoFiles, REPO_ROOT } from './repo-files';
import { realProviders, refuseRealProviders } from './real-providers';

/** The variables the check reads, as the `.env.example` files name them. */
const CREDENTIALS = [
  'STRIPE_SECRET_KEY',
  'TWILIO_SID',
  'TWILIO_AUTH_TOKEN',
  'FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH',
  'GEMINI_API_KEY',
  'RESEND_API_KEY',
  'RESEND_GATEWAY_API_KEY',
];

/** A suite's tracked test environment, after its bootstrap's fake Resend. */
const testEnv = (path: string): NodeJS.ProcessEnv => ({
  ...parseEnvFile(readFileSync(join(REPO_ROOT, path), 'utf8')),
  RESEND_BASE_URL: 'http://localhost:40000',
});

describe('real providers', () => {
  it('names every credential the check reads as an .env.example names it', () => {
    const documented = new Set(
      readRepoFiles('.env.example', 'services/*/.env.example').flatMap(
        ({ text }) => [...envDocumentedKeys(text)],
      ),
    );

    expect(CREDENTIALS.filter((name) => !documented.has(name))).toEqual([]);
  });

  it('finds nothing in any tracked test environment', () => {
    const files = [
      ...readRepoFiles('services/*/.env.test').map(({ path }) => path),
      'test/gateway-contract/gateway.env',
    ];

    expect(
      files.flatMap((path) =>
        realProviders(testEnv(path)).map((line) => `${path}: ${line}`),
      ),
    ).toEqual([]);
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  it.each([
    [{ TWILIO_SID: 'AC1' }, /^Twilio: TWILIO_SID set/],
    [{ TWILIO_AUTH_TOKEN: 't' }, /^Twilio: TWILIO_AUTH_TOKEN set/],
    [
      { FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH: './key.json' },
      /^Firebase Cloud Messaging: FIREBASE_MESSAGING_SERVICE_ACCOUNT_PATH set/,
    ],
    [{ GEMINI_API_KEY: 'AIza' }, /^Gemini: GEMINI_API_KEY set/],
    [{ STRIPE_SECRET_KEY: 'sk_test_...' }, /^Stripe: STRIPE_SECRET_KEY set/],
    [
      { RESEND_API_KEY: 're_test_placeholder' },
      /^Resend: RESEND_API_KEY set, and RESEND_BASE_URL is unset/,
    ],
    [
      { FIREBASE_SERVICE_ACCOUNT_PATH: './key.json' },
      /^Firebase Auth: FIREBASE_AUTH_EMULATOR_HOST is not a local emulator/,
    ],
  ])('refuses %j, naming it', (env, line) => {
    expect(realProviders(env)).toEqual([expect.stringMatching(line)]);
    expect(() => refuseRealProviders(env)).toThrow(
      new RegExp(`  - ${line.source.slice(1)}`),
    );
  });

  it('lets a key through to a fake on this machine, and Gemini only when allowed', () => {
    expect(
      realProviders({
        STRIPE_SECRET_KEY: 'sk_test_fake_stripe',
        STRIPE_API_BASE_URL: 'http://localhost:12111',
        RESEND_API_KEY: 're_live',
        RESEND_BASE_URL: 'http://127.0.0.1:12112',
        FIREBASE_SERVICE_ACCOUNT_PATH: './key.json',
        FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099',
        TWILIO_SID: ' ',
      }),
    ).toEqual([]);
    expect(realProviders({ GEMINI_API_KEY: 'AIza' }, { gemini: true })).toEqual(
      [],
    );
  });
});
