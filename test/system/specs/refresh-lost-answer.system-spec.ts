import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import { REFRESH_REANSWER_WINDOW_MS } from '@synapsedesk/contracts';
import { Session, expectOk } from '../utils/client';
import { authDb } from '../utils/db';
import { DEMO_PASSWORD, seededActors } from '../utils/seeded-actor';

/**
 * A refresh whose answer never arrived, against the real gateway and auth:
 * auth rotated the token and the client never got the successor, so it tries
 * again with the token it still holds.
 *
 * Within the re-answer window, while the successor is unused, that retry gets
 * the same successor and the session goes on. Past the window, or once the
 * successor is used, the old token is a replay.
 */
const REFRESH_COOKIE = 'refresh_token';
const auth = authDb();

/** The refresh throttle counts every refresh here; the rows start from zero. */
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

/** A signed-in session, and the refresh token it holds now. */
async function signedIn(): Promise<{ session: Session; token: string }> {
  await clearThrottles();
  const { requester } = await seededActors();
  const session = new Session();
  expectOk(
    await session.post('/auth/login', {
      email: requester.email,
      password: DEMO_PASSWORD,
    }),
    'the requester signs in',
  );
  return { session, token: session.cookie(REFRESH_COOKIE)! };
}

/** Refreshes, then loses the answer: the session holds the old token again. */
async function refreshAndLoseTheAnswer(
  session: Session,
  old: string,
): Promise<string> {
  expectOk(await session.post('/auth/refresh'), 'the refresh that is lost');
  const successor = session.cookie(REFRESH_COOKIE)!;
  expect(successor).not.toBe(old);
  session.setCookie(REFRESH_COOKIE, old);
  return successor;
}

const sha256 = (token: string) =>
  createHash('sha256').update(token).digest('hex');

describe('a refresh whose answer was lost', () => {
  afterAll(() => auth.$disconnect());

  it('is retried with the old token within the window and gets the same successor: the session goes on', async () => {
    const { session, token } = await signedIn();
    const successor = await refreshAndLoseTheAnswer(session, token);

    expectOk(await session.post('/auth/refresh'), 'the retry');

    expect(session.cookie(REFRESH_COOKIE)).toBe(successor);
    expectOk(await session.get('/users/me'), 'the session after the retry');
  });

  it('past the window, the old token is a replay: refused, and the session is over', async () => {
    const { session, token } = await signedIn();
    const successor = await refreshAndLoseTheAnswer(session, token);
    await auth.deviceSession.update({
      where: { refreshTokenHash: sha256(token) },
      data: {
        rotatedAt: new Date(Date.now() - REFRESH_REANSWER_WINDOW_MS - 1_000),
      },
    });

    expect((await session.post('/auth/refresh')).status).toBe(401);

    // The whole family, the successor the client never got included.
    session.setCookie(REFRESH_COOKIE, successor);
    expect((await session.post('/auth/refresh')).status).toBe(401);
  });

  it('once the successor is used, the old token is a replay', async () => {
    const { session, token } = await signedIn();
    const successor = await refreshAndLoseTheAnswer(session, token);
    const other = new Session();
    other.setCookie(REFRESH_COOKIE, successor);
    expectOk(await other.post('/auth/refresh'), 'the successor used');

    expect((await session.post('/auth/refresh')).status).toBe(401);
  });
});
