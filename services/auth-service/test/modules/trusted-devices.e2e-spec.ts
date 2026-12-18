import { status } from '@grpc/grpc-js';
import { expectRpc } from '@synapsedesk/testing/rpc';
import { MAX_REMEMBERED_ACCOUNTS_PER_BROWSER } from '@synapsedesk/contracts';
import { toProtoTimestamp } from '@synapsedesk/grpc-proto';
import { generateSync } from 'otplib';
import {
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
  requestOrigin,
} from '../utils';
import {
  createDeviceSession,
  createPasswordResetToken,
  createTrustedDeviceSession,
  seedTenantWithUser,
  TEST_PASSWORD,
} from '../factories';
import { AuthService } from '../../src/modules/auth/auth.service';
import { TwoFactorAuthService } from '../../src/modules/auth/two-factor-auth.service';
import { SessionsService } from '../../src/modules/sessions/sessions.service';
import { ExpiredRecordsPruner } from '../../src/modules/sessions/expired-records.job';

/**
 * "Remember this device" lives in `trusted_devices`, apart from the sessions
 * signed in from it: a sign-out ends the session and keeps the trust, and a
 * remembered session refreshes like any other. Each row is one line of the
 * events table in the auth batch's review: what keeps the trust, and what ends
 * it.
 */
describe('Trusted devices (e2e)', () => {
  let fx: E2eFixture;
  let auth: AuthService;
  let twoFactor: TwoFactorAuthService;
  let sessions: SessionsService;

  const currentStep = () => Math.floor(Date.now() / 1000 / 30);

  /** Two-step on for the user, with the enrollment's step spent before the test. */
  async function enroll(userId: string): Promise<string> {
    const setup = await twoFactor.generateTwoFactor({ userId });
    const secret = new URL(setup.otpauthUri).searchParams.get('secret')!;
    await twoFactor.activateTwoFactor(
      { userId, code: generateSync({ secret }) },
      requestOrigin(),
    );
    await fx.prisma.user.update({
      where: { id: userId },
      data: { twoFactorLastTimeStep: currentStep() - 1 },
    });
    return secret;
  }

  /** A sign-in through the code with "Remember this device", as the web does it. */
  async function rememberedSignIn(email: string, secret: string) {
    const login = await auth.login(
      { email, password: TEST_PASSWORD },
      requestOrigin(),
    );
    return twoFactor.authenticateTwoFactor(
      {
        twoFactorToken: login.twoFactorToken!,
        code: generateSync({ secret }),
        rememberDevice: true,
      },
      requestOrigin(),
    );
  }

  /** Whether a sign-in from this device token is asked for the code. */
  async function asksForCode(email: string, deviceToken: string) {
    const login = await auth.login(
      { email, password: TEST_PASSWORD, deviceToken },
      requestOrigin(),
    );
    return login.requiresTwoFactor;
  }

  /** A user with two-step on (a stub secret: these rows never type a code). */
  async function twoStepUser() {
    const t = await seedTenantWithUser(fx.prisma);
    await fx.prisma.user.update({
      where: { id: t.user.id },
      data: { isTwoFactorEnabled: true, twoFactorSecret: 'stub-secret' },
    });
    return t;
  }

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    auth = fx.moduleRef.get(AuthService);
    twoFactor = fx.moduleRef.get(TwoFactorAuthService);
    sessions = fx.moduleRef.get(SessionsService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  it('a remembered session refreshes three times in a row', async () => {
    // Rotation used to copy the device's unique hash onto the next row, so the
    // first refresh of a remembered session failed and signed the user out.
    const { user } = await seedTenantWithUser(fx.prisma);
    const secret = await enroll(user.id);
    const signedIn = await rememberedSignIn(user.email, secret);
    expect(signedIn.deviceToken).toBeTruthy();

    let refreshToken = signedIn.refreshToken;
    for (let n = 0; n < 3; n++) {
      const next = await auth.refreshToken({ refreshToken }, requestOrigin());
      expect(next.refreshToken).toBeTruthy();
      refreshToken = next.refreshToken;
    }
    // The newest row still names the device.
    const device = await fx.prisma.trustedDevice.findFirstOrThrow({
      where: { userId: user.id },
    });
    expect(
      await fx.prisma.deviceSession.count({
        where: { userId: user.id, trustedDeviceId: device.id, rotatedAt: null },
      }),
    ).toBe(1);
  });

  it("replaying a spent token of a remembered session ends that device's trust", async () => {
    // A replay means the token was stolen, and the thief likely holds the
    // device cookie too: burning the family alone would let them skip 2FA.
    const { user } = await seedTenantWithUser(fx.prisma);
    const secret = await enroll(user.id);
    const signedIn = await rememberedSignIn(user.email, secret);
    const spent = signedIn.refreshToken;
    const next = await auth.refreshToken(
      { refreshToken: spent },
      requestOrigin(),
    );
    // The successor used: the spent token's re-answer is over, so it replays.
    await auth.refreshToken(
      { refreshToken: next.refreshToken },
      requestOrigin(),
    );

    await expectRpc(
      auth.refreshToken({ refreshToken: spent }, requestOrigin()),
      status.UNAUTHENTICATED,
    );

    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
    expect(await asksForCode(user.email, signedIn.deviceToken!)).toBe(true);
  });

  it('a refresh after the account is locked takes the trust with the sessions', async () => {
    const { user } = await twoStepUser();
    const { refreshToken } = await createTrustedDeviceSession(
      fx.prisma,
      user.id,
    );
    await fx.prisma.user.update({
      where: { id: user.id },
      data: { isLocked: true },
    });

    await expectRpc(
      auth.refreshToken({ refreshToken }, requestOrigin()),
      status.UNAUTHENTICATED,
    );

    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
    expect(
      await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
    ).toBe(0);
  });

  it('a sign-out keeps the trust: the next sign-in skips the code', async () => {
    const { user } = await seedTenantWithUser(fx.prisma);
    const secret = await enroll(user.id);
    const signedIn = await rememberedSignIn(user.email, secret);

    await auth.logout({
      refreshToken: signedIn.refreshToken,
      allDevices: false,
    });

    expect(await asksForCode(user.email, signedIn.deviceToken!)).toBe(false);
  });

  it('signing out of all devices ends the trust', async () => {
    const { user } = await twoStepUser();
    const { refreshToken, deviceToken } = await createTrustedDeviceSession(
      fx.prisma,
      user.id,
    );

    await auth.logout({ refreshToken, allDevices: true });

    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
    expect(await asksForCode(user.email, deviceToken)).toBe(true);
  });

  it("a password change keeps the current device's trust and ends every other", async () => {
    const { user, org } = await twoStepUser();
    const current = await createTrustedDeviceSession(fx.prisma, user.id);
    const other = await createTrustedDeviceSession(fx.prisma, user.id);

    await auth.changePassword(
      {
        currentPassword: TEST_PASSWORD,
        newPassword: 'BrandNewPass1!',
        refreshToken: current.refreshToken,
      },
      memberContext({ id: user.id, organizationId: org.id }),
    );

    expect(
      await fx.prisma.trustedDevice.findUnique({
        where: { id: current.trustedDevice.id },
      }),
    ).not.toBeNull();
    expect(
      await fx.prisma.trustedDevice.findUnique({
        where: { id: other.trustedDevice.id },
      }),
    ).toBeNull();
  });

  it('a password reset ends the trust of every device', async () => {
    const { user } = await twoStepUser();
    const { deviceToken } = await createTrustedDeviceSession(
      fx.prisma,
      user.id,
    );
    await createTrustedDeviceSession(fx.prisma, user.id);
    const { token } = await createPasswordResetToken(fx.prisma, user.id);

    await auth.resetPassword({ token, newPassword: 'ResetPass99!' });

    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
    // Two-step is still on, and nothing remembers this device any more.
    const login = await auth.login(
      { email: user.email, password: 'ResetPass99!', deviceToken },
      requestOrigin(),
    );
    expect(login.requiresTwoFactor).toBe(true);
  });

  it('turning two-step off ends the trust of every device', async () => {
    const { user } = await seedTenantWithUser(fx.prisma);
    const secret = await enroll(user.id);
    await rememberedSignIn(user.email, secret);
    await fx.prisma.user.update({
      where: { id: user.id },
      data: { twoFactorLastTimeStep: currentStep() - 1 },
    });

    await twoFactor.disableTwoFactor({
      userId: user.id,
      password: TEST_PASSWORD,
      code: generateSync({ secret }),
    });

    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
  });

  it('removing a session from the sessions list ends its device’s trust', async () => {
    const t = await twoStepUser();
    const removed = await createTrustedDeviceSession(fx.prisma, t.user.id);
    const kept = await createTrustedDeviceSession(fx.prisma, t.user.id);

    await sessions.revokeSession(
      { sessionId: removed.session.id, refreshToken: '' },
      memberContext({ id: t.user.id, organizationId: t.org.id }),
    );

    expect(await asksForCode(t.user.email, removed.deviceToken)).toBe(true);
    // Another device of the same user keeps its own.
    expect(await asksForCode(t.user.email, kept.deviceToken)).toBe(false);
  });

  it('removing a spent session of a device still ends its trust', async () => {
    // The device is found through every row of the family, so the session the
    // list shows (the newest) ends the trust the first row was granted.
    const t = await twoStepUser();
    const first = await createTrustedDeviceSession(fx.prisma, t.user.id, {
      rotatedAt: new Date(),
    });
    const newest = await createDeviceSession(fx.prisma, t.user.id, {
      familyId: first.session.familyId,
      trustedDeviceId: first.trustedDevice.id,
    });

    await sessions.revokeSession(
      { sessionId: newest.session.id, refreshToken: '' },
      memberContext({ id: t.user.id, organizationId: t.org.id }),
    );

    expect(await asksForCode(t.user.email, first.deviceToken)).toBe(true);
  });

  it('forgetting a device ends its trust and keeps the session signed in', async () => {
    const t = await twoStepUser();
    const { session, deviceToken } = await createTrustedDeviceSession(
      fx.prisma,
      t.user.id,
    );

    await sessions.revokeSessionTrust(
      { sessionId: session.id, refreshToken: '' },
      memberContext({ id: t.user.id, organizationId: t.org.id }),
    );

    expect(await asksForCode(t.user.email, deviceToken)).toBe(true);
    expect(
      await fx.prisma.deviceSession.count({ where: { id: session.id } }),
    ).toBe(1);
  });

  it('the sessions list reports isTrusted and trustedUntil from the device', async () => {
    // The API's shape is unchanged since trust left `device_sessions`: both
    // fields now come from the trusted device the session names.
    const t = await twoStepUser();
    const own = memberContext({ id: t.user.id, organizationId: t.org.id });
    const remembered = await createTrustedDeviceSession(fx.prisma, t.user.id);
    const plain = await createDeviceSession(fx.prisma, t.user.id);

    const before = await sessions.listSessions({ refreshToken: '' }, own);
    const item = (id: string, list: typeof before) =>
      list.items.find((entry) => entry.id === id)!;
    expect(item(remembered.session.id, before).isTrusted).toBe(true);
    expect(item(remembered.session.id, before).trustedUntil).toEqual(
      toProtoTimestamp(remembered.trustedDevice.trustedUntil),
    );
    expect(item(plain.session.id, before).isTrusted).toBe(false);
    expect(item(plain.session.id, before).trustedUntil).toBeUndefined();

    await sessions.revokeSessionTrust(
      { sessionId: remembered.session.id, refreshToken: '' },
      own,
    );
    const after = await sessions.listSessions({ refreshToken: '' }, own);
    expect(item(remembered.session.id, after).isTrusted).toBe(false);
    expect(item(remembered.session.id, after).trustedUntil).toBeUndefined();
  });

  it('forgetting every device ends every trust', async () => {
    const t = await twoStepUser();
    const a = await createTrustedDeviceSession(fx.prisma, t.user.id);
    const b = await createTrustedDeviceSession(fx.prisma, t.user.id);

    const { untrustedCount } = await sessions.revokeAllTrust(
      memberContext({ id: t.user.id, organizationId: t.org.id }),
    );

    expect(untrustedCount).toBe(2);
    expect(await asksForCode(t.user.email, a.deviceToken)).toBe(true);
    expect(await asksForCode(t.user.email, b.deviceToken)).toBe(true);
  });

  it('after 30 days the trust has lapsed, and the nightly prune deletes it', async () => {
    const { user } = await twoStepUser();
    const { deviceToken } = await createTrustedDeviceSession(
      fx.prisma,
      user.id,
      {},
      { trustedUntil: new Date(Date.now() - 1000) },
    );

    expect(await asksForCode(user.email, deviceToken)).toBe(true);

    await fx.moduleRef.get(ExpiredRecordsPruner).prune();
    expect(
      await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
    ).toBe(0);
  });

  describe('several accounts remembered on one browser', () => {
    /** Whether a sign-in presenting this list is asked for the code. */
    async function asksWith(email: string, deviceTokens: string[]) {
      const login = await auth.login(
        { email, password: TEST_PASSWORD, deviceTokens },
        requestOrigin(),
      );
      return login.requiresTwoFactor;
    }

    it("skips the code when one of the browser's tokens is this account's", async () => {
      const a = await twoStepUser();
      const b = await twoStepUser();
      const bs = await createTrustedDeviceSession(fx.prisma, b.user.id);
      const as = await createTrustedDeviceSession(fx.prisma, a.user.id);

      expect(
        await asksWith(a.user.email, [bs.deviceToken, as.deviceToken]),
      ).toBe(false);
    });

    it("never counts another account's token for this one, whatever the list holds", async () => {
      // Every token in the list is live, and none is A's: A is asked. The
      // planted-token attack is this row with the attacker's own token.
      const a = await twoStepUser();
      const b = await twoStepUser();
      const c = await twoStepUser();
      const bs = await createTrustedDeviceSession(fx.prisma, b.user.id);
      const cs = await createTrustedDeviceSession(fx.prisma, c.user.id);

      expect(
        await asksWith(a.user.email, [bs.deviceToken, cs.deviceToken]),
      ).toBe(true);
    });

    it('more tokens than the cap are truncated to the newest', async () => {
      // The gateway never sends more than the cap. A longer list came from
      // elsewhere; it's cut to the newest rather than refused, so a sign-in
      // never fails over a cookie the person can't see.
      const a = await twoStepUser();
      const mine = await createTrustedDeviceSession(fx.prisma, a.user.id);
      const filler = Array.from(
        { length: MAX_REMEMBERED_ACCOUNTS_PER_BROWSER },
        (_, n) => `filler-token-${n}-aaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
      );

      // A's token oldest, five newer after it: cut off.
      expect(await asksWith(a.user.email, [mine.deviceToken, ...filler])).toBe(
        true,
      );
      // A's token newest: kept.
      expect(await asksWith(a.user.email, [...filler, mine.deviceToken])).toBe(
        false,
      );
    });

    it('the superseded single field still counts, for a gateway one release behind', async () => {
      const a = await twoStepUser();
      const mine = await createTrustedDeviceSession(fx.prisma, a.user.id);

      expect(await asksForCode(a.user.email, mine.deviceToken)).toBe(false);
    });
  });

  it('a sign-in on a remembered device names the device on its session', async () => {
    // So removing that later session from the list ends the trust too.
    const { user } = await twoStepUser();
    const { deviceToken, trustedDevice } = await createTrustedDeviceSession(
      fx.prisma,
      user.id,
    );

    const login = await auth.login(
      { email: user.email, password: TEST_PASSWORD, deviceToken },
      requestOrigin(),
    );

    expect(login.requiresTwoFactor).toBe(false);
    expect(
      await fx.prisma.deviceSession.count({
        where: { userId: user.id, trustedDeviceId: trustedDevice.id },
      }),
    ).toBe(2);
    // And the use is stamped.
    const used = await fx.prisma.trustedDevice.findUniqueOrThrow({
      where: { id: trustedDevice.id },
    });
    expect(used.lastUsedAt).not.toBeNull();
  });
});
