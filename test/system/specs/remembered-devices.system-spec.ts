/**
 * @file Several accounts remembered on one browser, end to end.
 *
 * The real gateway and auth-service, one HTTP client holding one cookie jar
 * (one browser), two accounts with two-step on. Each account's "Remember this
 * device" is its own token in the browser's `sd_device_token` list; one
 * account's token never counts for another, and one account ending its trust
 * leaves the other's.
 *
 * The accounts are made for this file in the demo's first tenant, written to
 * auth-service's database with a known password, and deleted afterwards:
 * turning two-step on for a seeded demo actor would make the web e2e, which
 * signs in as those actors, ask for a code.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash } from 'bcrypt';
import Redis from 'ioredis';
import { generateSync } from 'otplib';
import { Session, expectOk } from '../utils/client';
import { authDb } from '../utils/db';
import { manifest } from '../utils/seeded-actor';

const DEVICE_COOKIE = 'sd_device_token';
const PASSWORD = 'RememberMe1!';
const NEW_PASSWORD = 'BrandNewPass1!';

type Account = { id: string; email: string; secret: string };
type SignIn = { requiresTwoFactor?: boolean };

const auth = authDb();
const run = randomUUID().slice(0, 8);

/** The rate-limit counters, cleared before each sign-in: A signs in eight times. */
async function clearThrottles(): Promise<void> {
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  try {
    const patterns = ['throttle:*', '{*}:hits', '{*}:blocked'];
    const keys = (await Promise.all(patterns.map((p) => redis.keys(p)))).flat();
    if (keys.length > 0) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}

/** Waits for the next 30-second TOTP step, so a code isn't one already spent. */
function nextStep(): Promise<void> {
  const left = 30_000 - (Date.now() % 30_000) + 1_000;
  return new Promise((resolve) => setTimeout(resolve, left));
}

/** A verified account of the demo's first tenant, with two-step turned on. */
async function account(name: string): Promise<Account> {
  const email = `remembered-${name}-${run}@devices.test`;
  const user = await auth.user.create({
    data: {
      organizationId: manifest().tenants[0].organizationId,
      email,
      fullName: `Remembered ${name.toUpperCase()}`,
      passwordHash: await hash(PASSWORD, 4),
      isEmailVerified: true,
    },
    select: { id: true },
  });
  const session = new Session();
  expectOk(
    await session.post('/auth/login', { email, password: PASSWORD }),
    `${name} signs in to enroll`,
  );
  const setup = expectOk(
    await session.post<{ otpauthUri: string }>('/auth/2fa/setup'),
    `${name} starts two-step`,
  );
  const secret = new URL(setup.otpauthUri).searchParams.get('secret')!;
  expectOk(
    await session.post('/auth/2fa/enable', { code: generateSync({ secret }) }),
    `${name} turns two-step on`,
  );
  expectOk(await session.post('/auth/logout', {}), `${name} signs out`);
  return { id: user.id, email, secret };
}

/** Signs in on `browser`; whether the code was asked. */
async function signIn(
  browser: Session,
  who: Account,
  password = PASSWORD,
): Promise<boolean> {
  await clearThrottles();
  const login = expectOk(
    await browser.post<SignIn>('/auth/login', { email: who.email, password }),
    `${who.email} signs in`,
  );
  return login.requiresTwoFactor === true;
}

/** Answers the code with "Remember this device". */
async function rememberWithCode(browser: Session, who: Account) {
  expectOk(
    await browser.post('/auth/2fa/authenticate', {
      code: generateSync({ secret: who.secret }),
      rememberDevice: true,
    }),
    `${who.email} answers the code`,
  );
}

const signOut = async (browser: Session) =>
  expectOk(await browser.post('/auth/logout', {}), 'sign out');

describe('Several accounts remembered on one browser', () => {
  const browser = new Session();
  let a: Account;
  let b: Account;
  let c: Account;
  /** C's remembered token, from C's own browser: step 7 plants it. */
  let cToken: string;

  beforeAll(async () => {
    await clearThrottles();
    a = await account('a');
    b = await account('b');
    c = await account('c');
    // Enabling spent this step's code for each of them.
    await nextStep();

    const cBrowser = new Session();
    expect(await signIn(cBrowser, c)).toBe(true);
    await rememberWithCode(cBrowser, c);
    cToken = cBrowser.cookie(DEVICE_COOKIE)!;
    expect(cToken).toBeTruthy();
  });

  afterAll(async () => {
    // Their sessions, trusted devices and codes go with them.
    await auth.user.deleteMany({
      where: { id: { in: [a?.id, b?.id, c?.id].filter(Boolean) } },
    });
    await auth.$disconnect();
  });

  it('1. A remembers this browser and refreshes; after a sign-out A signs in without the code', async () => {
    expect(await signIn(browser, a)).toBe(true);
    await rememberWithCode(browser, a);
    // The remembered session itself refreshing, as the web does 15 minutes
    // in: the session the old design's trust rode on, whose first refresh
    // failed. Step 4 refreshes a session signed in THROUGH the trust, which
    // never carried it, so only this one can see that clash.
    for (let n = 0; n < 3; n++) {
      expectOk(await browser.post('/auth/refresh'), `A's refresh ${n + 1}`);
    }
    await signOut(browser);

    expect(await signIn(browser, a)).toBe(false);
    await signOut(browser);
  });

  it("2. B on the same browser is asked for the code: A's token never counts for B", async () => {
    expect(await signIn(browser, b)).toBe(true);
    await rememberWithCode(browser, b);
    await signOut(browser);
  });

  it('3. both are remembered at once: A and B each skip the code', async () => {
    expect(await signIn(browser, a)).toBe(false);
    await signOut(browser);
    expect(await signIn(browser, b)).toBe(false);
    await signOut(browser);
  });

  it('4. A refreshes three times, signs out and in: still no code', async () => {
    expect(await signIn(browser, a)).toBe(false);
    for (let n = 0; n < 3; n++) {
      expectOk(await browser.post('/auth/refresh'), `A's refresh ${n + 1}`);
    }
    await signOut(browser);

    expect(await signIn(browser, a)).toBe(false);
    await signOut(browser);
  });

  it("5. A signs out of every device: A is asked again, and B still isn't", async () => {
    expect(await signIn(browser, a)).toBe(false);
    expectOk(await browser.post('/auth/logout/all'), 'A signs out everywhere');

    expect(await signIn(browser, a)).toBe(true);
    expect(await signIn(browser, b)).toBe(false);
    await signOut(browser);
  });

  it('6. B resets their password: B is asked for the code again', async () => {
    const raw = randomBytes(32).toString('base64url');
    await auth.passwordResetToken.create({
      data: {
        userId: b.id,
        tokenHash: createHash('sha256').update(raw).digest('hex'),
        expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    expectOk(
      await new Session().post('/auth/password/reset', {
        token: raw,
        newPassword: NEW_PASSWORD,
      }),
      "B's password reset",
    );

    expect(await signIn(browser, b, NEW_PASSWORD)).toBe(true);
  });

  it("7. C's live token planted in this browser: A is still asked for the code", async () => {
    const held = browser.cookie(DEVICE_COOKIE);
    browser.setCookie(DEVICE_COOKIE, held ? `${held}.${cToken}` : cToken);

    expect(await signIn(browser, a)).toBe(true);
  });
});
