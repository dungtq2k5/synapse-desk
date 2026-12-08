import request from 'supertest';
import { of } from 'rxjs';
import { faker } from '@faker-js/faker';
import { MAX_REMEMBERED_ACCOUNTS_PER_BROWSER } from '@synapsedesk/contracts';
import {
  API,
  DEVICE_COOKIE,
  E2eFixture,
  REFRESH_COOKIE,
  TWO_FA_COOKIE,
  anonymousAgent,
  authenticatedAgent,
  bootstrapE2eTest,
  flushTestRedis,
  parseSetCookie,
  signTwoFactorToken,
} from '../utils';
import { wireLoginSuccess, wireUser } from '../fixtures/wire';

/**
 * The device cookie as a LIST: one token per remembered account, never shared,
 * newest last, at most `MAX_REMEMBERED_ACCOUNTS_PER_BROWSER`. The gateway
 * appends on "Remember", sends the whole list at sign-in, reads a malformed
 * cookie as empty, and no longer clears it when one account's trust ends.
 */
describe('Remembered devices: the cookie list (e2e)', () => {
  let fx: E2eFixture;

  /** A token as auth-service mints it: base64url, 43 characters. */
  const token = () => faker.string.alphanumeric(43);
  const list = (...tokens: string[]) => tokens.join('.');

  /** "Remember this device" answered with `minted`, from a browser holding `cookie`. */
  async function remember(minted: string, cookie?: string) {
    fx.stubs.twoFactor.authenticateTwoFactor.mockReturnValue(
      of({
        accessToken: 'access-token-fixture',
        refreshToken: 'refresh-token-fixture',
        deviceToken: minted,
        user: wireUser(),
        warning: undefined,
      }),
    );
    const challenge = `${TWO_FA_COOKIE}=${signTwoFactorToken({
      sub: faker.string.uuid(),
      is2faPending: true,
    })}`;
    return request(fx.app.getHttpServer())
      .post(`${API}/auth/2fa/authenticate`)
      .set(
        'Cookie',
        cookie ? [challenge, `${DEVICE_COOKIE}=${cookie}`] : [challenge],
      )
      .send({ code: '123456', rememberDevice: true });
  }

  /** The device tokens the gateway sent auth-service on a sign-in with `cookie`. */
  async function sentOnSignIn(cookie: string): Promise<string[]> {
    fx.stubs.auth.login.mockReturnValue(of(wireLoginSuccess()));
    await anonymousAgent(fx.app)
      .post(`${API}/auth/login`)
      .set('Cookie', `${DEVICE_COOKIE}=${cookie}`)
      .send({ email: 'someone@remembered.test', password: 'Passw0rd!' });
    const [sent] = fx.stubs.auth.login.mock.calls.at(-1)!;
    return sent.deviceTokens;
  }

  beforeAll(async () => {
    await flushTestRedis();
    fx = await bootstrapE2eTest();
  });

  beforeEach(async () => {
    await flushTestRedis();
    jest.clearAllMocks();
  });

  afterAll(() => fx.close());

  it('after one remember, the cookie holds that token', async () => {
    const first = token();
    const res = await remember(first);

    expect(parseSetCookie(res.headers['set-cookie'])[DEVICE_COOKIE].value).toBe(
      first,
    );
  });

  it('after a second account remembers, the cookie holds both, newest last', async () => {
    const first = token();
    const second = token();
    const res = await remember(second, first);

    expect(parseSetCookie(res.headers['set-cookie'])[DEVICE_COOKIE].value).toBe(
      list(first, second),
    );
  });

  it('at the cap, the oldest token is dropped', async () => {
    const held = Array.from(
      { length: MAX_REMEMBERED_ACCOUNTS_PER_BROWSER },
      token,
    );
    const next = token();
    const res = await remember(next, list(...held));

    expect(parseSetCookie(res.headers['set-cookie'])[DEVICE_COOKIE].value).toBe(
      list(...held.slice(1), next),
    );
  });

  it('a remember resets the cookie’s max age', async () => {
    const res = await remember(token(), list(token()));

    expect(
      parseSetCookie(res.headers['set-cookie'])[DEVICE_COOKIE].maxAge,
    ).toBe(Number(process.env.COOKIE_DEVICE_MAX_AGE) / 1000);
  });

  it('a sign-in sends every token the cookie holds', async () => {
    const tokens = [token(), token(), token()];

    expect(await sentOnSignIn(list(...tokens))).toEqual(tokens);
  });

  it.each([
    ['not base64url', 'not a token!'],
    ['an empty entry', `${token()}..${token()}`],
    [
      'more tokens than the cap',
      list(
        ...Array.from(
          { length: MAX_REMEMBERED_ACCOUNTS_PER_BROWSER + 1 },
          token,
        ),
      ),
    ],
  ])(
    'a malformed cookie (%s) is read as no tokens, never an error',
    async (_, cookie) => {
      expect(await sentOnSignIn(cookie)).toEqual([]);
    },
  );

  describe('ending one account’s trust no longer clears the cookie', () => {
    /** Whether a response cleared the device cookie. */
    const clearedDevice = (res: { headers: Record<string, unknown> }) =>
      parseSetCookie(res.headers['set-cookie'] as string[])[DEVICE_COOKIE] !==
      undefined;

    it('signing out with allDevices', async () => {
      fx.stubs.auth.logout.mockReturnValue(of({ revokedSessionCount: 2 }));
      const res = await authenticatedAgent(fx.app)
        .post(`${API}/auth/logout`)
        .set('Cookie', [
          `${REFRESH_COOKIE}=some-refresh-token`,
          `${DEVICE_COOKIE}=${list(token(), token())}`,
        ])
        .send({ allDevices: true });

      expect(res.status).toBe(200);
      expect(clearedDevice(res)).toBe(false);
    });

    it('signing out of every device', async () => {
      fx.stubs.auth.logoutAll.mockReturnValue(of({ revokedSessionCount: 3 }));
      const res = await authenticatedAgent(fx.app).post(
        `${API}/auth/logout/all`,
      );

      expect(res.status).toBe(200);
      expect(clearedDevice(res)).toBe(false);
    });

    it('turning two-step off', async () => {
      fx.stubs.twoFactor.disableTwoFactor.mockReturnValue(of({}));
      const res = await authenticatedAgent(fx.app)
        .delete(`${API}/auth/2fa`)
        .send({ code: '123456', password: 'Passw0rd!' });

      expect(res.status).toBe(200);
      expect(clearedDevice(res)).toBe(false);
    });

    it('removing the current session from the list', async () => {
      fx.stubs.session.revokeSession.mockReturnValue(
        of({ wasCurrent: true, revokedCount: 1 }),
      );
      const res = await authenticatedAgent(fx.app).delete(
        `${API}/auth/sessions/${faker.string.uuid()}`,
      );

      expect(res.status).toBe(200);
      expect(clearedDevice(res)).toBe(false);
    });

    it('a password reset', async () => {
      fx.stubs.auth.resetPassword.mockReturnValue(
        of({ revokedSessionCount: 2 }),
      );
      const res = await anonymousAgent(fx.app)
        .post(`${API}/auth/password/reset`)
        .send({ token: 'reset-token', newPassword: 'BrandNewPass1!' });

      expect(res.status).toBe(200);
      expect(clearedDevice(res)).toBe(false);
    });
  });
});
