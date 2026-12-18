import { Logger } from '@nestjs/common';
import type * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { RpcException } from '@nestjs/microservices';
import { expectRpc, rpcCode } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import {
  AuditAction,
  MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
  EmailTemplateName,
  OrgStatus,
  REFRESH_REANSWER_WINDOW_MS,
  SystemRoleName,
} from '@synapsedesk/contracts';
import { compareAlphabetically, readErrorDetails } from '@synapsedesk/core';
import {
  E2eFixture,
  bootstrapE2eTest,
  holdStorage,
  memberContext,
  requestOrigin,
} from '../utils';
import {
  addMember,
  createDeviceSession,
  createOrganization,
  createPasswordResetToken,
  createTrustedDeviceSession,
  createUserWithPassword,
  hashTestPassword,
  seedTenantWithUser,
  TEST_PASSWORD,
} from '../factories';
import { AuthService } from '../../src/modules/auth/auth.service';
import { OrganizationsService } from '../../src/modules/organizations/organizations.service';
import { SessionsService } from '../../src/modules/sessions/sessions.service';
import { ExpiredRecordsPruner } from '../../src/modules/sessions/expired-records.job';
import { UsersService } from '../../src/modules/users/users.service';
import { ACCOUNT_CAP_MESSAGE, hashToken } from '../../src/common/utils';
import { fromProtoOrgStatus, GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';

describe('Auth core (e2e)', () => {
  let fx: E2eFixture;
  let auth: AuthService;
  let sessions: SessionsService;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    auth = fx.moduleRef.get(AuthService);
    sessions = fx.moduleRef.get(SessionsService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  /** The live account a registration made: its answer carries no ids. */
  const accountOf = (email: string) =>
    fx.prisma.user.findFirstOrThrow({
      where: { email, deletedAt: null },
      select: { id: true, organizationId: true },
    });

  /**
   * `count` accounts with a password on `email`, one per new tenant, hashed at
   * `rounds` (the suite's 4 unless a row needs production's cost).
   */
  const accountsOn = async (email: string, count: number, rounds = 4) => {
    const passwordHash = await jest
      .requireActual<typeof bcrypt>('bcrypt')
      .hash(TEST_PASSWORD, rounds);
    for (let i = 0; i < count; i++) {
      const org = await createOrganization(fx.prisma);
      await fx.prisma.user.create({
        data: {
          email,
          fullName: 'Robin',
          organizationId: org.id,
          passwordHash,
        },
      });
    }
  };

  // ---------------------------------------------------------------- register

  describe('register', () => {
    it('1. a matching allowedEmailDomains auto-joins that tenant', async () => {
      const org = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['acme-join.test'],
      });

      await auth.register(
        {
          email: 'newcomer@acme-join.test',
          password: TEST_PASSWORD,
          fullName: 'Newcomer',
        },
        requestOrigin(),
      );

      expect((await accountOf('newcomer@acme-join.test')).organizationId).toBe(
        org.id,
      );
    });

    describe('the seat alarm', () => {
      /**
       * A registration takes a seat and is never refused for one.
       *
       * `seatsInUse` counts every active member and every pending invitation
       * with no agent/end-user distinction, so a domain match consumes a seat
       * exactly as an invited agent does. The decision is that the tenant is
       * TOLD rather than the user blocked — telling somebody their own
       * workspace exists and will not let them in is the worse outcome for a
       * tenant one seat over. known-gaps #19.
       *
       * Spied rather than asserted through `limit_alert_generations`: the
       * question here is whether this path reports the crossing at all, and the
       * alarm's own behavior is already covered where it lives.
       */
      const spyAlarm = () =>
        jest.spyOn(fx.moduleRef.get(OrganizationsService), 'alertOnSeats');

      it('**1c. joins a FULL workspace rather than refusing**', async () => {
        // The decision, pinned. A hard cap here would be one
        // `RESOURCE_EXHAUSTED` throw; this asserts it is not there.
        const org = await createOrganization(fx.prisma, {
          allowedEmailDomains: ['acme-full.test'],
          maxAgentSeats: 1,
        });
        await createUserWithPassword(fx.prisma, {
          organizationId: org.id,
          email: 'first@acme-full.test',
        });

        const alertOnSeats = spyAlarm().mockResolvedValue(undefined);

        try {
          await auth.register(
            {
              email: 'second@acme-full.test',
              password: TEST_PASSWORD,
              fullName: 'Second',
            },
            requestOrigin(),
          );

          expect(
            (await accountOf('second@acme-full.test')).organizationId,
          ).toBe(org.id);

          // **…and the crossing is reported.** Without this the usage page
          // shows `used > limit` with no event behind it, which is the half of
          // the row that had no product cost.
          expect(alertOnSeats).toHaveBeenCalledTimes(1);
          expect(alertOnSeats).toHaveBeenCalledWith(org.id, 1);
        } finally {
          alertOnSeats.mockRestore();
        }
      });

      it('**1d. CREATING a workspace evaluates nothing**', async () => {
        // A founder is the first member of a free-tier tenant, so evaluating
        // there is a query to learn that one is fewer than the cap. This is the
        // test that keeps `seatAlarm: null` and the founder branch agreeing.
        const alertOnSeats = spyAlarm().mockResolvedValue(undefined);

        try {
          await auth.register(
            {
              email: 'founder@nobody-owns-this.test',
              password: TEST_PASSWORD,
              fullName: 'Founder',
            },
            requestOrigin(),
          );

          expect(alertOnSeats).not.toHaveBeenCalled();
        } finally {
          alertOnSeats.mockRestore();
        }
      });

      it('**1e. an alarm failure does not fail the registration**', async () => {
        // `alertOnSeats` queries `seatsInUse` before it reaches `evaluate`'s
        // internal guard, so it can reject — a pool timeout is enough — and an
        // unhandled rejection terminates the process. This is the `.catch()`
        // earning its place, and the assertion that turns a bare `void` back
        // into a red test.
        const org = await createOrganization(fx.prisma, {
          allowedEmailDomains: ['acme-alarm-down.test'],
          maxAgentSeats: 5,
        });

        const alertOnSeats = spyAlarm().mockRejectedValue(
          new Error('the pool is exhausted'),
        );

        try {
          await auth.register(
            {
              email: 'joiner@acme-alarm-down.test',
              password: TEST_PASSWORD,
              fullName: 'Joiner',
            },
            requestOrigin(),
          );

          expect(
            (await accountOf('joiner@acme-alarm-down.test')).organizationId,
          ).toBe(org.id);
          expect(alertOnSeats).toHaveBeenCalled();
        } finally {
          alertOnSeats.mockRestore();
        }
      });
    });

    it('**1a. an address whose quoted local part names an allowed domain joins nothing**', async () => {
      // An evil.example mailbox. Split on its first `@`, it read as
      // acme-quoted.test and joined that tenant.
      const org = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['acme-quoted.test'],
      });
      const email = '"x@acme-quoted.test@"@evil.example';

      await expectRpc(
        auth.register(
          { email, password: TEST_PASSWORD, fullName: 'Not Acme' },
          requestOrigin(),
        ),
        status.INVALID_ARGUMENT,
      );

      expect(await fx.prisma.user.count({ where: { email } })).toBe(0);
      expect(
        await fx.prisma.user.count({ where: { organizationId: org.id } }),
      ).toBe(0);
    });

    it('1b. a domain-matched joiner gets End User, not Org Admin', async () => {
      // The distinction that stops "anyone with a matching address" from
      // owning the tenant.
      await createOrganization(fx.prisma, {
        allowedEmailDomains: ['acme-join2.test'],
      });

      await auth.register(
        {
          email: 'joiner@acme-join2.test',
          password: TEST_PASSWORD,
          fullName: 'Joiner',
        },
        requestOrigin(),
      );

      const user = await fx.prisma.user.findUniqueOrThrow({
        where: { id: (await accountOf('joiner@acme-join2.test')).id },
        include: { roles: true },
      });
      expect(user.roles.map((r) => r.name)).toEqual([SystemRoleName.END_USER]);
    });

    it('2. no matching domain founds a PENDING_ONBOARDING org, allowing no domain', async () => {
      await auth.register(
        {
          email: 'founder@brand-new.test',
          password: TEST_PASSWORD,
          fullName: 'Founder',
        },
        requestOrigin(),
      );

      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: {
          id: (await accountOf('founder@brand-new.test')).organizationId!,
        },
      });
      expect(org.status).toBe(OrgStatus.PENDING_ONBOARDING);
      // The founder's address is unproven, so their domain waits for settings.
      expect(org.allowedEmailDomains).toEqual([]);
    });

    it("2a. a second sign-up on the founder's domain founds its own workspace", async () => {
      // Before, the founder's workspace allowed their domain, so the first
      // person from any free-mail domain became the tenant every later one
      // joined.
      for (const email of ['first@gmx.com', 'second@gmx.com']) {
        await auth.register(
          { email, password: TEST_PASSWORD, fullName: 'Someone' },
          requestOrigin(),
        );
      }

      const first = await accountOf('first@gmx.com');
      const second = await accountOf('second@gmx.com');
      expect(second.organizationId).not.toBe(first.organizationId);
    });

    it('2c. a domain two organizations allow joins neither, and says so in the log', async () => {
      // Nothing settles which one the registrant belongs to, and picking a row
      // would hand their name and address to whichever the database returned.
      const orgA = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['shared.test'],
      });
      const orgB = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['shared.test'],
      });
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => {});

      await auth.register(
        {
          email: 'newcomer@shared.test',
          password: TEST_PASSWORD,
          fullName: 'Newcomer',
        },
        requestOrigin(),
      );

      const joined = (await accountOf('newcomer@shared.test')).organizationId;
      expect([orgA.id, orgB.id]).not.toContain(joined);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Sign-up on shared.test joined no organization: more than one allows it',
        ),
      );
      warn.mockRestore();
    });

    it('2b. the founder of a new tenant gets Org Admin', async () => {
      // Without this the workspace has no administrator and no path to one:
      // inviting an admin already requires `user.invite`.
      await auth.register(
        {
          email: 'boss@fresh-tenant.test',
          password: TEST_PASSWORD,
          fullName: 'Boss',
        },
        requestOrigin(),
      );

      const user = await fx.prisma.user.findUniqueOrThrow({
        where: { id: (await accountOf('boss@fresh-tenant.test')).id },
        include: { roles: true },
      });
      expect(user.roles.map((r) => r.name)).toEqual([SystemRoleName.ORG_ADMIN]);
    });

    it('3. the same address twice IN ONE TENANT answers as a new sign-up, and tells the owner', async () => {
      await createOrganization(fx.prisma, {
        allowedEmailDomains: ['dupe.test'],
      });
      // A new address per run: the notice's window lives in Redis, which the
      // fixture doesn't clear.
      const email = `twice-${randomUUID()}@dupe.test`;
      const origin = requestOrigin();
      const signUp = (fullName: string) =>
        auth.register({ email, password: TEST_PASSWORD, fullName }, origin);

      const fresh = await signUp('First');
      fx.notifications.sendEmail.mockClear();
      const taken = await signUp('Second');

      expect(taken).toEqual(fresh);
      expect(taken).toEqual({
        userId: '',
        organizationId: '',
        email,
        requiresEmailVerification: true,
      });
      expect(await fx.prisma.user.count({ where: { email } })).toBe(1);
      expect(fx.notifications.sendEmail).toHaveBeenCalledTimes(1);
      expect(fx.notifications.sendEmail).toHaveBeenCalledWith({
        template: EmailTemplateName.SIGN_UP_ATTEMPT,
        to: email,
        data: { fullName: 'First', origin, atAccountCap: false },
      });
    });

    it('3b. the owner is told once an hour, however often the address is tried', async () => {
      await createOrganization(fx.prisma, {
        allowedEmailDomains: ['dupe-again.test'],
      });
      const email = `again-${randomUUID()}@dupe-again.test`;
      const signUp = () =>
        auth.register(
          { email, password: TEST_PASSWORD, fullName: 'Again' },
          requestOrigin(),
        );

      const fresh = await signUp();
      fx.notifications.sendEmail.mockClear();
      const answers = [await signUp(), await signUp(), await signUp()];

      expect(answers).toEqual([fresh, fresh, fresh]);
      expect(fx.notifications.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('4. the same address in TWO tenants both succeed', async () => {
      // The contractor / re-hire case: uniqueness is per tenant (RDM).
      const orgA = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['client-a.test'],
      });
      const orgB = await createOrganization(fx.prisma);

      await auth.register(
        {
          email: 'contractor@client-a.test',
          password: TEST_PASSWORD,
          fullName: 'C',
        },
        requestOrigin(),
      );

      // Registration joins only orgA, the one tenant allowing the domain, so
      // the second account is created directly: registration cannot target a
      // specific tenant by design.
      const second = await createUserWithPassword(fx.prisma, {
        email: 'contractor@client-a.test',
        organizationId: orgB.id,
      });

      expect(
        await fx.prisma.user.count({
          where: { email: 'contractor@client-a.test', organizationId: orgA.id },
        }),
      ).toBe(1);
      expect(second.organizationId).toBe(orgB.id);
      expect(
        await fx.prisma.user.count({
          where: { email: 'contractor@client-a.test' },
        }),
      ).toBe(2);
    });

    it(`5a. at the cap of ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS}, registration answers as for a taken address, and tells the owner why`, async () => {
      // A distinct refusal would make registration a way to learn what an
      // address holds. A new address per run: the notice's window is in Redis.
      const email = `robin-${randomUUID()}@capped.test`;
      await accountsOn(email, MAX_PASSWORD_ACCOUNTS_PER_ADDRESS);
      const organizations = await fx.prisma.organization.count();
      fx.notifications.sendEmail.mockClear();
      const origin = requestOrigin();

      const answer = await auth.register(
        { email, password: TEST_PASSWORD, fullName: 'Someone' },
        origin,
      );

      expect(answer).toEqual({
        userId: '',
        organizationId: '',
        email,
        requiresEmailVerification: true,
      });
      expect(await fx.prisma.user.count({ where: { email } })).toBe(
        MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
      );
      // Checked before a founder's workspace exists: none is left behind.
      expect(await fx.prisma.organization.count()).toBe(organizations);
      expect(fx.notifications.sendEmail).toHaveBeenCalledWith({
        template: EmailTemplateName.SIGN_UP_ATTEMPT,
        to: email,
        data: { fullName: 'Robin', origin, atAccountCap: true },
      });
    });

    it("5b. accounts without a password (Google, admin-created) don't count toward the cap", async () => {
      await accountsOn(
        'robin@mixed.test',
        MAX_PASSWORD_ACCOUNTS_PER_ADDRESS - 1,
      );
      for (let i = 0; i < 3; i++) {
        const org = await createOrganization(fx.prisma);
        await fx.prisma.user.create({
          data: {
            email: 'robin@mixed.test',
            fullName: 'Robin',
            organizationId: org.id,
            passwordHash: null,
          },
        });
      }

      await auth.register(
        {
          email: 'robin@mixed.test',
          password: TEST_PASSWORD,
          fullName: 'Robin',
        },
        requestOrigin(),
      );

      expect(
        await fx.prisma.user.count({
          where: { email: 'robin@mixed.test', passwordHash: { not: null } },
        }),
      ).toBe(MAX_PASSWORD_ACCOUNTS_PER_ADDRESS);
    });

    it('5. two CONCURRENT identical registrations leave exactly one row and answer alike', async () => {
      // The only test that actually exercises `users_org_email_key`. The
      // service-layer findFirst cannot prevent this — both requests read
      // "free" — so if the partial index were missing, this would create two
      // accounts and no error, which is what a double-clicked submit produces.
      await createOrganization(fx.prisma, {
        allowedEmailDomains: ['race.test'],
      });

      const attempt = () =>
        auth.register(
          {
            email: 'racer@race.test',
            password: TEST_PASSWORD,
            fullName: 'Racer',
          },
          requestOrigin(),
        );

      const [one, other] = await Promise.all([attempt(), attempt()]);

      // The loser of the race gets the same answer the pre-check gives, not a
      // raw P2002 leaking through as INTERNAL.
      expect(one).toEqual(other);
      expect(
        await fx.prisma.user.count({ where: { email: 'racer@race.test' } }),
      ).toBe(1);
    });

    it('6. a soft-deleted address is re-registrable in that tenant', async () => {
      // The re-hire case `users_org_email_key`'s `WHERE deleted_at IS NULL`
      // exists for. A full unique index would keep the departed employee
      // enrolled forever.
      const org = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['rehire.test'],
      });

      await createUserWithPassword(fx.prisma, {
        email: 'boomerang@rehire.test',
        organizationId: org.id,
        deletedAt: new Date(),
      });

      await auth.register(
        {
          email: 'boomerang@rehire.test',
          password: TEST_PASSWORD,
          fullName: 'Back',
        },
        requestOrigin(),
      );

      expect((await accountOf('boomerang@rehire.test')).organizationId).toBe(
        org.id,
      );
    });
  });

  // ------------------------------------------------------------------- login

  describe('login', () => {
    it('with no password to check, still runs one comparison: an unknown address takes as long as a wrong password', async () => {
      // Spied, not timed: the comparison is what costs the time.
      const { org } = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.create({
        data: {
          email: 'only-google@timing.test',
          fullName: 'Google Only',
          organizationId: org.id,
          passwordHash: null,
        },
      });
      // The module itself: `import * as` hands this file a frozen copy, and the
      // service reads through to the module on every call.
      const compare = jest.spyOn(
        jest.requireActual<typeof bcrypt>('bcrypt'),
        'compare',
      );

      try {
        for (const email of ['nobody@timing.test', 'only-google@timing.test']) {
          compare.mockClear();
          await expectRpc(
            auth.login({ email, password: 'Whatever1!' }, requestOrigin()),
            status.UNAUTHENTICATED,
          );
          expect(compare).toHaveBeenCalledTimes(1);
          expect(compare.mock.calls[0]).toEqual([
            'Whatever1!',
            expect.stringMatching(/^\$2[aby]\$/),
          ]);
        }
      } finally {
        compare.mockRestore();
      }
    });

    it("10. loginWithTenant refuses an org outside the token's verified set", async () => {
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);

      // Same address in both tenants -> a genuine tenant-selection response.
      const email = 'multi@tenant-select.test';
      await fx.prisma.user.update({
        where: { id: a.user.id },
        data: { email },
      });
      await fx.prisma.user.update({
        where: { id: b.user.id },
        data: { email },
      });

      const login = await auth.login(
        { email, password: TEST_PASSWORD },
        requestOrigin(),
      );
      expect(login.requiresTenantSelection).toBe(true);

      // A third, unrelated tenant the token says nothing about.
      const outsider = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        auth.loginWithTenant(
          {
            tenantSelectionToken: login.tenantSelectionToken!,
            organizationId: outsider.org.id,
          },
          requestOrigin(),
        ),
        status.UNAUTHENTICATED,
      );
    });

    it('**a sign-in creates its session only after storage answered**', async () => {
      // Every way a session is issued (sign-in, two-step, invitations) asks
      // storage for the avatar's URL first, so no session row exists while an
      // answer could still outlive the gateway's deadline.
      const { user } = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: user.id },
        data: {
          avatarUrl: `organizations/${user.organizationId}/avatars/a.png`,
        },
      });
      const held = holdStorage(fx);

      const pending = auth.login(
        { email: user.email, password: TEST_PASSWORD },
        requestOrigin(),
      );
      await held.reached();

      expect(
        await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
      ).toBe(0);

      held.release();
      expect((await pending).refreshToken).toBeTruthy();
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
      ).toBe(1);
    });

    it('11. tenant selection is resolved BEFORE 2FA is evaluated', async () => {
      // 2FA policy is a per-tenant setting, so it is unanswerable until the
      // tenant is known. If the order flipped, a user would be challenged by
      // whichever tenant happened to be read first.
      const enforcing = await seedTenantWithUser(fx.prisma, {
        organization: { enforceTwoFactor: true },
      });
      const relaxed = await seedTenantWithUser(fx.prisma);

      const email = 'both@order-check.test';
      await fx.prisma.user.updateMany({
        where: { id: { in: [enforcing.user.id, relaxed.user.id] } },
        data: { email },
      });

      const result = await auth.login(
        { email, password: TEST_PASSWORD },
        requestOrigin(),
      );

      expect(result.requiresTenantSelection).toBe(true);
      expect(result.requiresTwoFactor).toBe(false);
      expect(result.twoFactorToken).toBeFalsy();
    });

    it(`12a. at the cap, a sign-in costs ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS} comparisons at production's 12 rounds, inside the gateway's deadline`, async () => {
      // The cap's whole reason: one comparison per account, and the gateway
      // gives up after GRPC_DEADLINE_MS. Hashed at 12 for this row only.
      await accountsOn(
        'robin@at-cap.test',
        MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
        12,
      );
      const compare = jest.spyOn(
        jest.requireActual<typeof bcrypt>('bcrypt'),
        'compare',
      );

      try {
        const started = performance.now();
        await expectRpc(
          auth.login(
            { email: 'robin@at-cap.test', password: 'NotThePassword1!' },
            requestOrigin(),
          ),
          status.UNAUTHENTICATED,
        );
        const elapsed = performance.now() - started;

        expect(compare).toHaveBeenCalledTimes(
          MAX_PASSWORD_ACCOUNTS_PER_ADDRESS,
        );
        expect(elapsed).toBeLessThan(GRPC_DEADLINE_MS);
      } finally {
        compare.mockRestore();
      }
    });

    it('12. every candidate is password-checked — no short-circuit on first match', async () => {
      // Stopping at the first match would make response time a side channel for
      // how many tenants own an address.
      //
      // Asserted behaviorally rather than by counting `bcrypt.compare` calls:
      // bcrypt's exports are non-configurable, so `jest.spyOn` on it throws
      // "Cannot redefine property". This is the stronger assertion anyway —
      // three accounts share one address, the FIRST and THIRD share a password,
      // and the second does not. A loop that stopped at the first match would
      // find one account and log straight in; only a loop that checks all three
      // finds two and asks which tenant.
      const first = await seedTenantWithUser(fx.prisma);
      const second = await seedTenantWithUser(fx.prisma, {
        password: 'DifferentPass1!',
      });
      const third = await seedTenantWithUser(fx.prisma);

      const email = 'triple@no-shortcircuit.test';
      await fx.prisma.user.updateMany({
        where: { id: { in: [first.user.id, second.user.id, third.user.id] } },
        data: { email },
      });

      const result = await auth.login(
        { email, password: TEST_PASSWORD },
        requestOrigin(),
      );

      expect(result.requiresTenantSelection).toBe(true);
      expect(
        result.tenants.map((t) => t.organizationId).sort(compareAlphabetically),
      ).toEqual([first.org.id, third.org.id].sort(compareAlphabetically));
    });

    it('13. a wrong password and an unknown address fail identically', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);

      const wrongPassword = auth
        .login(
          { email: user.email, password: 'NotThePassword1!' },
          requestOrigin(),
        )
        .catch((e: unknown) => e);
      const unknownAddress = auth
        .login(
          { email: 'nobody@nowhere.test', password: TEST_PASSWORD },
          requestOrigin(),
        )
        .catch((e: unknown) => e);

      const [a, b] = await Promise.all([wrongPassword, unknownAddress]);

      expect(rpcCode(a)).toBe(status.UNAUTHENTICATED);
      expect(rpcCode(b)).toBe(status.UNAUTHENTICATED);
      // Identical message too: a different one is an enumeration oracle even
      // when the status matches.
      expect((a as RpcException).getError()).toEqual(
        (b as RpcException).getError(),
      );
    });

    it('a locked account cannot log in', async () => {
      const { user } = await seedTenantWithUser(fx.prisma, {
        user: { isLocked: true },
      });

      await expectRpc(
        auth.login(
          { email: user.email, password: TEST_PASSWORD },
          requestOrigin(),
        ),
        status.UNAUTHENTICATED,
      );
    });

    it('a member of a FROZEN tenant cannot log in', async () => {
      const { user } = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.FROZEN },
      });

      const error = await auth
        .login({ email: user.email, password: TEST_PASSWORD }, requestOrigin())
        .then(
          () => {
            throw new Error('Expected a refusal');
          },
          (caught: RpcException) =>
            caught.getError() as { code: number; message: string },
        );

      // The deck's words for every cause, and the status as data: the web
      // recognizes the refusal by `details`, never by the sentence.
      expect(error.code).toBe(status.PERMISSION_DENIED);
      expect(readErrorDetails(error.message)).toEqual({
        details: { organizationStatus: OrgStatus.FROZEN },
        message:
          "This organization can't be opened. Contact support to restore access",
      });
    });

    it('/users/me says the organization’s status and name in every status, and nothing for a Super Admin', async () => {
      const users = fx.moduleRef.get(UsersService);

      for (const organizationStatus of [
        OrgStatus.ACTIVE,
        OrgStatus.SUSPENDED_PAST_DUE,
        OrgStatus.FROZEN,
      ]) {
        const { user, org } = await seedTenantWithUser(fx.prisma, {
          organization: { status: organizationStatus },
        });
        const current = await users.getCurrentUser(user.id);

        expect([
          fromProtoOrgStatus(current.organizationStatus),
          current.organizationName,
        ]).toEqual([organizationStatus, org.name]);
      }

      const superAdmin = await fx.prisma.user.findFirstOrThrow({
        where: { organizationId: null },
      });
      const current = await users.getCurrentUser(superAdmin.id);
      expect([
        fromProtoOrgStatus(current.organizationStatus),
        current.organizationName,
      ]).toEqual([null, undefined]);
    });
  });

  // ----------------------------------------------------------------- refresh

  describe('refresh', () => {
    it('14. an unknown hash is UNAUTHENTICATED', async () => {
      await expectRpc(
        auth.refreshToken(
          { refreshToken: 'not-a-real-token' },
          requestOrigin(),
        ),
        status.UNAUTHENTICATED,
      );
    });

    it('16. a live token rotates in place: same family, old row marked spent', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
      );

      const result = await auth.refreshToken({ refreshToken }, requestOrigin());

      const oldRow = await fx.prisma.deviceSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      const newRow = await fx.prisma.deviceSession.findUniqueOrThrow({
        where: { refreshTokenHash: hashToken(result.refreshToken) },
      });

      expect(oldRow.rotatedAt).not.toBeNull();
      expect(newRow.familyId).toBe(session.familyId);
      expect(result.refreshToken).not.toBe(refreshToken);
    });

    it('15. REPLAY of a spent token revokes the entire family', async () => {
      // The single most important test in this module. Presenting an
      // already-rotated token, once its successor is in use, means either the
      // attacker or the victim is replaying — the family is compromised either
      // way, so all of it dies.
      const { user } = await seedTenantWithUser(fx.prisma);
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
      );

      const rotated = await auth.refreshToken(
        { refreshToken },
        requestOrigin(),
      );
      // The successor is used: the first token's re-answer is over.
      const next = await auth.refreshToken(
        { refreshToken: rotated.refreshToken },
        requestOrigin(),
      );

      await expectRpc(
        auth.refreshToken({ refreshToken }, requestOrigin()),
        status.UNAUTHENTICATED,
      );

      // Not just the replayed row: the successor the legitimate client is
      // holding must die too, or the attacker keeps the session they stole.
      expect(
        await fx.prisma.deviceSession.count({
          where: { familyId: session.familyId },
        }),
      ).toBe(0);
      await expectRpc(
        auth.refreshToken({ refreshToken: next.refreshToken }, requestOrigin()),
        status.UNAUTHENTICATED,
      );
    });

    it('**the same token presented five times at once rotates once, and all five get the same successor**', async () => {
      // Two tabs (or a retried refresh) presenting one token together: one
      // wins the spend, and the others, within the re-answer window, are
      // answered with that same successor rather than burning the family.
      const { user } = await seedTenantWithUser(fx.prisma);
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
      );

      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          auth.refreshToken({ refreshToken }, requestOrigin()),
        ),
      );

      expect(new Set(results.map((r) => r.refreshToken)).size).toBe(1);
      expect(results.filter((r) => !r.reanswered)).toHaveLength(1);
      const rows = await fx.prisma.deviceSession.findMany({
        where: { familyId: session.familyId },
      });
      expect(rows.filter((row) => row.rotatedAt === null)).toHaveLength(1);
      expect(rows).toHaveLength(2);
    });

    describe('the re-answer window', () => {
      /** A session rotated once: the token presented, and the answer to it. */
      const rotatedOnce = async () => {
        const { user } = await seedTenantWithUser(fx.prisma);
        const { session, refreshToken } = await createDeviceSession(
          fx.prisma,
          user.id,
        );
        const first = await auth.refreshToken(
          { refreshToken },
          requestOrigin(),
        );
        fx.audit.record.mockClear();
        return { user, session, refreshToken, first };
      };

      it('a token presented again within the window gets the identical successor, a fresh access token, and nothing extended', async () => {
        const { session, refreshToken, first } = await rotatedOnce();
        const successor = await fx.prisma.deviceSession.findUniqueOrThrow({
          where: { refreshTokenHash: hashToken(first.refreshToken) },
        });

        const logged = jest.spyOn(Logger.prototype, 'log');

        const again = await auth.refreshToken(
          { refreshToken },
          requestOrigin(),
        );

        expect(again.refreshToken).toBe(first.refreshToken);
        expect(again.reanswered).toBe(true);
        expect(first.reanswered).toBe(false);
        expect(again.accessToken).toBeTruthy();
        const after = await fx.prisma.deviceSession.findUniqueOrThrow({
          where: { id: successor.id },
        });
        expect(after.expiresAt).toEqual(successor.expiresAt);
        expect(after.rotatedAt).toBeNull();
        expect(
          await fx.prisma.deviceSession.count({
            where: { familyId: session.familyId },
          }),
        ).toBe(2);
        // A log line naming the family, not an audit row: the tenant's audit
        // log would fill with a second tab's routine re-answers.
        expect(fx.audit.record).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledWith(
          expect.stringContaining(
            `answered with the same successor in family ${session.familyId}`,
          ),
        );
        logged.mockRestore();
      });

      it('past the window it is a replay: the family is revoked and the replay audited', async () => {
        const { user, session, refreshToken } = await rotatedOnce();
        await fx.prisma.deviceSession.update({
          where: { id: session.id },
          data: {
            rotatedAt: new Date(
              Date.now() - REFRESH_REANSWER_WINDOW_MS - 1_000,
            ),
          },
        });

        await expectRpc(
          auth.refreshToken({ refreshToken }, requestOrigin()),
          status.UNAUTHENTICATED,
        );

        expect(
          await fx.prisma.deviceSession.count({
            where: { familyId: session.familyId },
          }),
        ).toBe(0);
        expect(fx.audit.record).toHaveBeenCalledWith(
          expect.objectContaining({ sub: user.id }),
          expect.objectContaining({
            action: AuditAction.REFRESH_TOKEN_REPLAYED,
            metadata: { familyId: session.familyId },
          }),
        );
      });

      it('once the successor is used, the old token is a replay, and its seal was cleared on that use', async () => {
        const { session, refreshToken, first } = await rotatedOnce();

        await auth.refreshToken(
          { refreshToken: first.refreshToken },
          requestOrigin(),
        );
        const rotated = await fx.prisma.deviceSession.findUniqueOrThrow({
          where: { id: session.id },
        });
        expect(rotated.successorSealed).toBeNull();

        await expectRpc(
          auth.refreshToken({ refreshToken }, requestOrigin()),
          status.UNAUTHENTICATED,
        );
      });

      it('a used successor is never re-answered, even with its predecessor’s seal still there', async () => {
        // Clear-on-use and this check are two guards on one rule: either alone
        // keeps a used successor from being handed out again.
        const { session, refreshToken, first } = await rotatedOnce();
        await fx.prisma.deviceSession.update({
          where: { refreshTokenHash: hashToken(first.refreshToken) },
          data: { rotatedAt: new Date() },
        });

        await expectRpc(
          auth.refreshToken({ refreshToken }, requestOrigin()),
          status.UNAUTHENTICATED,
        );
        expect(
          await fx.prisma.deviceSession.count({
            where: { familyId: session.familyId },
          }),
        ).toBe(0);
      });

      it('a seal that does not open is a replay, never a crash', async () => {
        const { session, refreshToken } = await rotatedOnce();
        await fx.prisma.deviceSession.update({
          where: { id: session.id },
          data: { successorSealed: Buffer.alloc(64, 7) },
        });

        await expectRpc(
          auth.refreshToken({ refreshToken }, requestOrigin()),
          status.UNAUTHENTICATED,
        );
        expect(
          await fx.prisma.deviceSession.count({
            where: { familyId: session.familyId },
          }),
        ).toBe(0);
      });

      it('the sweep clears a seal past the window and leaves one inside it', async () => {
        const old = await rotatedOnce();
        const fresh = await rotatedOnce();
        await fx.prisma.deviceSession.update({
          where: { id: old.session.id },
          data: {
            rotatedAt: new Date(
              Date.now() - REFRESH_REANSWER_WINDOW_MS - 1_000,
            ),
          },
        });

        await fx.moduleRef.get(ExpiredRecordsPruner).prune();

        const seals = await fx.prisma.deviceSession.findMany({
          where: { id: { in: [old.session.id, fresh.session.id] } },
          select: { id: true, successorSealed: true },
        });
        expect(
          Object.fromEntries(
            seals.map((row) => [row.id, row.successorSealed !== null]),
          ),
        ).toEqual({ [old.session.id]: false, [fresh.session.id]: true });
      });
    });

    it('**nothing commits before storage answers, so nothing slow follows the commit**', async () => {
      // The answer needs the avatar's signed URL from storage-service. Asked
      // after the rotation committed, a slow storage made the gateway's
      // deadline expire with the token already spent and the client never
      // told: its next refresh was a replay. Asked first, the rotation waits.
      const { user } = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: user.id },
        data: {
          avatarUrl: `organizations/${user.organizationId}/avatars/a.png`,
        },
      });
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
      );
      const held = holdStorage(fx);

      const pending = auth.refreshToken({ refreshToken }, requestOrigin());
      await held.reached();

      const meanwhile = await fx.prisma.deviceSession.findMany({
        where: { familyId: session.familyId },
      });
      expect(meanwhile.map((row) => row.rotatedAt)).toEqual([null]);

      held.release();
      await pending;
      expect(
        await fx.prisma.deviceSession.count({
          where: { familyId: session.familyId },
        }),
      ).toBe(2);
    });

    it('an expired session is refused and the row removed', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
        {
          expiresAt: new Date(Date.now() - 1000),
        },
      );

      await expectRpc(
        auth.refreshToken({ refreshToken }, requestOrigin()),
        status.UNAUTHENTICATED,
      );
      expect(
        await fx.prisma.deviceSession.findUnique({ where: { id: session.id } }),
      ).toBeNull();
    });

    it('refresh is where a mid-session lock takes effect', async () => {
      // The access token cannot be recalled, so refresh is the enforcement
      // point — and it must kill every session, not just this one.
      const { user } = await seedTenantWithUser(fx.prisma);
      const { refreshToken } = await createDeviceSession(fx.prisma, user.id);
      await createDeviceSession(fx.prisma, user.id);

      await fx.prisma.user.update({
        where: { id: user.id },
        data: { isLocked: true },
      });

      await expectRpc(
        auth.refreshToken({ refreshToken }, requestOrigin()),
        status.UNAUTHENTICATED,
      );
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
      ).toBe(0);
    });
  });

  // ------------------------------------------------------------------ logout

  describe('logout', () => {
    it('17. logout ends the presented session', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { session, refreshToken } = await createDeviceSession(
        fx.prisma,
        user.id,
      );
      await createDeviceSession(fx.prisma, user.id);

      const result = await auth.logout({ refreshToken, allDevices: false });

      expect(result.revokedSessionCount).toBe(1);
      expect(
        await fx.prisma.deviceSession.findUnique({ where: { id: session.id } }),
      ).toBeNull();
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
      ).toBe(1);
    });

    it('17b. allDevices ends every session for that user', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { refreshToken } = await createDeviceSession(fx.prisma, user.id);
      await createDeviceSession(fx.prisma, user.id);
      await createDeviceSession(fx.prisma, user.id);

      const result = await auth.logout({ refreshToken, allDevices: true });

      expect(result.revokedSessionCount).toBe(3);
    });

    it('logout on an already-dead session reports success, not 404', async () => {
      const result = await auth.logout({
        refreshToken: 'long-gone',
        allDevices: false,
      });
      expect(result.revokedSessionCount).toBe(0);
    });

    it('18. logoutAll clears sessions AND device trust', async () => {
      // The lost-laptop button. Leaving a `trusted_devices` row alive would let
      // the thief skip 2FA on their next login, which defeats the point.
      const { user } = await seedTenantWithUser(fx.prisma);
      await createTrustedDeviceSession(fx.prisma, user.id);
      await createTrustedDeviceSession(fx.prisma, user.id);

      const result = await auth.logoutAll(
        memberContext({ id: user.id, organizationId: user.organizationId }),
      );

      expect(result.revokedSessionCount).toBe(2);
      expect(
        await fx.prisma.trustedDevice.count({ where: { userId: user.id } }),
      ).toBe(0);
    });
  });

  // -------------------------------------------------------- change password

  describe('changePassword', () => {
    it('19. a passwordless (Google-only) account is FAILED_PRECONDITION', async () => {
      const { org } = await seedTenantWithUser(fx.prisma);
      const googleUser = await fx.prisma.user.create({
        data: {
          email: 'google-only@oauth.test',
          fullName: 'Google Only',
          organizationId: org.id,
          passwordHash: null,
        },
      });

      await expectRpc(
        auth.changePassword(
          { currentPassword: 'anything', newPassword: 'Whatever1!' },
          memberContext({ id: googleUser.id, organizationId: org.id }),
        ),
        status.FAILED_PRECONDITION,
      );
    });

    it('20. a wrong current password is PERMISSION_DENIED, not UNAUTHENTICATED', async () => {
      // A 401 would tell the client its session expired: it would refresh and
      // send the same wrong password again.
      const { user, org } = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        auth.changePassword(
          { currentPassword: 'WrongOne1!', newPassword: 'BrandNew1!' }, // NOSONAR
          memberContext({ id: user.id, organizationId: org.id }),
        ),
        status.PERMISSION_DENIED,
      );
    });

    it("21. success revokes every OTHER family and keeps the caller's own", async () => {
      // Distinct from a reset, which revokes everything: the actor here is
      // authenticated, so kicking them out of their own browser is hostile.
      const { user, org } = await seedTenantWithUser(fx.prisma);
      const mine = await createDeviceSession(fx.prisma, user.id);
      const other = await createDeviceSession(fx.prisma, user.id);
      const third = await createDeviceSession(fx.prisma, user.id);

      const result = await auth.changePassword(
        {
          currentPassword: TEST_PASSWORD,
          newPassword: 'BrandNewPass1!',
          refreshToken: mine.refreshToken,
        },
        memberContext({ id: user.id, organizationId: org.id }),
      );

      expect(result.revokedSessionCount).toBe(2);
      expect(
        await fx.prisma.deviceSession.findUnique({
          where: { id: mine.session.id },
        }),
      ).not.toBeNull();
      expect(
        await fx.prisma.deviceSession.findUnique({
          where: { id: other.session.id },
        }),
      ).toBeNull();
      expect(
        await fx.prisma.deviceSession.findUnique({
          where: { id: third.session.id },
        }),
      ).toBeNull();
    });

    it('21b. success tells the user, and the audit row carries no hash', async () => {
      const { user, org } = await seedTenantWithUser(fx.prisma);

      await auth.changePassword(
        { currentPassword: TEST_PASSWORD, newPassword: 'BrandNewPass1!' },
        memberContext({ id: user.id, organizationId: org.id }),
      );

      expect(fx.notifications.sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          template: EmailTemplateName.PASSWORD_CHANGED,
          to: user.email,
        }),
      );

      const [, event] = fx.audit.record.mock.calls.at(-1) as [
        unknown,
        { metadata?: Record<string, unknown> },
      ];
      expect(JSON.stringify(event.metadata)).not.toContain('$2b$');
    });

    it('reusing the current password as the new one is INVALID_ARGUMENT', async () => {
      const { user, org } = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        auth.changePassword(
          { currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD },
          memberContext({ id: user.id, organizationId: org.id }),
        ),
        status.INVALID_ARGUMENT,
      );
    });
  });

  // --------------------------------------------------------- password reset

  describe('forgot / reset password', () => {
    const RESET_PASSWORD = 'AfterReset1!';

    it('22. an unknown address is accepted silently — no enumeration', async () => {
      await expect(
        auth.forgotPassword({ email: 'ghost@nowhere.test' }, requestOrigin()),
      ).resolves.toEqual({});
      expect(fx.notifications.sendEmail).not.toHaveBeenCalled();
    });

    it('23. an address in two tenants gets ONE email with one labeled link each', async () => {
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);
      const email = 'shared@reset-multi.test';
      await fx.prisma.user.updateMany({
        where: { id: { in: [a.user.id, b.user.id] } },
        data: { email },
      });

      await auth.forgotPassword({ email }, requestOrigin());

      // One message, not two near-identical ones the recipient cannot tell
      // apart.
      expect(fx.notifications.sendEmail).toHaveBeenCalledTimes(1);
      const [command] = fx.notifications.sendEmail.mock.calls[0] as [
        { data: { links: { organizationName: string; url: string }[] } },
      ];
      expect(command.data.links).toHaveLength(2);
      expect(
        command.data.links
          .map((l) => l.organizationName)
          .sort(compareAlphabetically),
      ).toEqual([a.org.name, b.org.name].sort(compareAlphabetically));

      // One row per account, so each link resets its own tenant's password.
      expect(
        await fx.prisma.passwordResetToken.count({ where: { isUsed: false } }),
      ).toBe(2);
    });

    it('a locked account is skipped, still without saying so', async () => {
      const { user } = await seedTenantWithUser(fx.prisma, {
        user: { isLocked: true },
      });

      await expect(
        auth.forgotPassword({ email: user.email }, requestOrigin()),
      ).resolves.toEqual({});
      expect(fx.notifications.sendEmail).not.toHaveBeenCalled();
    });

    it('a fresh request invalidates the previous outstanding token', async () => {
      // Five clicks on "forgot password" must not leave five live tokens.
      const { user } = await seedTenantWithUser(fx.prisma);

      await auth.forgotPassword({ email: user.email }, requestOrigin());
      await auth.forgotPassword({ email: user.email }, requestOrigin());

      expect(
        await fx.prisma.passwordResetToken.count({
          where: { userId: user.id, isUsed: false },
        }),
      ).toBe(1);
    });

    it('24. a used or expired token validates as invalid', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);

      const used = await createPasswordResetToken(fx.prisma, user.id, {
        isUsed: true,
      });
      const expired = await createPasswordResetToken(fx.prisma, user.id, {
        expiresAt: new Date(Date.now() - 1000),
      });

      await expect(
        auth.validatePasswordResetToken({ token: used.token }),
      ).resolves.toEqual({ valid: false });
      await expect(
        auth.validatePasswordResetToken({ token: expired.token }),
      ).resolves.toEqual({ valid: false });
    });

    it('24b. a valid token returns a MASKED address, never the real one', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { token } = await createPasswordResetToken(fx.prisma, user.id);

      const result = await auth.validatePasswordResetToken({ token });

      expect(result.valid).toBe(true);
      // A stolen token must not become a way to read addresses out of the
      // database.
      expect(result.email).not.toBe(user.email);
      expect(result.email).toContain('*');
    });

    it('25. reset revokes EVERY session including trusted devices', async () => {
      // Unlike changePassword, the actor here is unauthenticated by
      // definition — there is no session that deserves sparing, and a trusted
      // device left alive lets the attacker back in without 2FA.
      const { user } = await seedTenantWithUser(fx.prisma);
      await createDeviceSession(fx.prisma, user.id);
      await createTrustedDeviceSession(fx.prisma, user.id);
      const { token } = await createPasswordResetToken(fx.prisma, user.id);

      const result = await auth.resetPassword({
        token,
        newPassword: RESET_PASSWORD,
      });

      expect(result.revokedSessionCount).toBe(2);
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: user.id } }),
      ).toBe(0);
    });

    it('25c. at the cap, a first password on an account without one is refused, saying why', async () => {
      // An admin-created account has no password until its owner resets one,
      // and that password costs every sign-in on the address a comparison.
      const email = 'robin@reset-cap.test';
      await accountsOn(email, MAX_PASSWORD_ACCOUNTS_PER_ADDRESS);
      const org = await createOrganization(fx.prisma);
      const passwordless = await fx.prisma.user.create({
        data: { email, fullName: 'Robin', organizationId: org.id },
      });
      const { token } = await createPasswordResetToken(
        fx.prisma,
        passwordless.id,
      );

      const error = await auth
        .resetPassword({ token, newPassword: RESET_PASSWORD })
        .then(
          () => undefined,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        code: status.FAILED_PRECONDITION,
        message: ACCOUNT_CAP_MESSAGE,
      });
      expect(
        (
          await fx.prisma.user.findUniqueOrThrow({
            where: { id: passwordless.id },
          })
        ).passwordHash,
      ).toBeNull();
    });

    it('25d. at the cap, resetting a password an account already has still works', async () => {
      // A changed password adds no comparison.
      const email = 'robin@reset-own.test';
      await accountsOn(email, MAX_PASSWORD_ACCOUNTS_PER_ADDRESS);
      const account = await fx.prisma.user.findFirstOrThrow({
        where: { email },
      });
      const { token } = await createPasswordResetToken(fx.prisma, account.id);

      await auth.resetPassword({ token, newPassword: RESET_PASSWORD });

      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: account.id },
      });
      expect(after.passwordHash).not.toBe(account.passwordHash);
    });

    it('25b. the new password works and the old one does not', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { token } = await createPasswordResetToken(fx.prisma, user.id);

      await auth.resetPassword({ token, newPassword: RESET_PASSWORD });

      await expectRpc(
        auth.login(
          { email: user.email, password: TEST_PASSWORD },
          requestOrigin(),
        ),
        status.UNAUTHENTICATED,
      );
      await expect(
        auth.login(
          { email: user.email, password: RESET_PASSWORD },
          requestOrigin(),
        ),
      ).resolves.toMatchObject({ requiresTenantSelection: false });
    });

    it('a Google-only account sets its first password through forgot-password', async () => {
      // No separate "set a password" route: the reset link is it, and
      // `hasPassword` on the current user is what tells the client to offer it.
      const users = fx.moduleRef.get(UsersService);
      const { user: withPassword, org } = await seedTenantWithUser(fx.prisma);
      const googleOnly = await fx.prisma.user.create({
        data: {
          email: 'first-password@oauth.test',
          fullName: 'Google Only',
          organizationId: org.id,
          passwordHash: null,
        },
      });
      const hasPassword = async (id: string) =>
        (await users.getCurrentUser(id)).hasPassword;

      expect([
        await hasPassword(withPassword.id),
        await hasPassword(googleOnly.id),
      ]).toEqual([true, false]);

      await auth.forgotPassword({ email: googleOnly.email }, requestOrigin());

      expect(fx.notifications.sendEmail).toHaveBeenCalledTimes(1);
      const [command] = fx.notifications.sendEmail.mock.calls[0] as [
        { template: string; data: { links: { url: string }[] } },
      ];
      expect(command.template).toBe(EmailTemplateName.PASSWORD_RESET);
      const token = new URL(command.data.links[0].url).searchParams.get(
        'token',
      )!;

      await auth.resetPassword({ token, newPassword: RESET_PASSWORD });

      await expect(
        auth.login(
          { email: googleOnly.email, password: RESET_PASSWORD },
          requestOrigin(),
        ),
      ).resolves.toMatchObject({ requiresTenantSelection: false });
      expect(await hasPassword(googleOnly.id)).toBe(true);
    });

    it('a reset token is single-use', async () => {
      const { user } = await seedTenantWithUser(fx.prisma);
      const { token } = await createPasswordResetToken(fx.prisma, user.id);

      await auth.resetPassword({ token, newPassword: RESET_PASSWORD });

      await expectRpc(
        auth.resetPassword({ token, newPassword: 'AgainAgain1!' }),
        status.FAILED_PRECONDITION,
      );
    });
  });

  // ----------------------------------------------------------------- google

  describe('google sign-in', () => {
    it('26. a new address creates an account with passwordHash null', async () => {
      // Which is exactly what makes login()'s OAuth-only guard reject it from
      // the password path.
      const firebase = fx.moduleRef.get<{
        verifyGoogleIdToken: (t: string) => Promise<unknown>;
      }>(
        // Resolved by class through the module, so the stub replaces the real
        // Firebase call without the suite needing credentials.
        (await import('../../src/modules/firebase/firebase.service'))
          .FirebaseService,
      );
      jest.spyOn(firebase, 'verifyGoogleIdToken').mockResolvedValue({
        email: 'fresh@google-signin.test',
        fullName: 'Fresh Google',
        avatarUrl: null,
        emailVerified: true,
      });

      await auth.googleSignIn({ idToken: 'stub' }, requestOrigin());

      const created = await fx.prisma.user.findFirstOrThrow({
        where: { email: 'fresh@google-signin.test' },
      });
      expect(created.passwordHash).toBeNull();
      expect(created.isEmailVerified).toBe(true);
    });

    it('**26b. a Google address whose quoted local part names an allowed domain joins nothing**', async () => {
      // Google never issues such an address; this path skips the gateway's
      // DTOs, so auth refuses it itself.
      const org = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['acme-quoted-google.test'],
      });
      const email = '"x@acme-quoted-google.test@"@evil.example';
      const firebase = fx.moduleRef.get<{
        verifyGoogleIdToken: (t: string) => Promise<unknown>;
      }>(
        (await import('../../src/modules/firebase/firebase.service'))
          .FirebaseService,
      );
      jest.spyOn(firebase, 'verifyGoogleIdToken').mockResolvedValue({
        email,
        fullName: 'Not Acme',
        avatarUrl: null,
        emailVerified: true,
      });

      await expectRpc(
        auth.googleSignIn({ idToken: 'stub' }, requestOrigin()),
        status.INVALID_ARGUMENT,
      );

      expect(await fx.prisma.user.count({ where: { email } })).toBe(0);
      expect(
        await fx.prisma.user.count({ where: { organizationId: org.id } }),
      ).toBe(0);
    });

    it('**26a. whoever founds an organization through Google is its Org Admin; a joiner is an End User**', async () => {
      // The same founder rule as the password path. Before it, a Google
      // founder got End User, and their new organization had no admin.
      await createOrganization(fx.prisma, {
        allowedEmailDomains: ['google-joined.test'],
      });
      const firebase = fx.moduleRef.get<{
        verifyGoogleIdToken: (t: string) => Promise<unknown>;
      }>(
        (await import('../../src/modules/firebase/firebase.service'))
          .FirebaseService,
      );
      const signUp = async (email: string) => {
        jest.spyOn(firebase, 'verifyGoogleIdToken').mockResolvedValue({
          email,
          fullName: 'Google Person',
          avatarUrl: null,
          emailVerified: true,
        });
        await auth.googleSignIn({ idToken: 'stub' }, requestOrigin());
        const user = await fx.prisma.user.findFirstOrThrow({
          where: { email },
          include: { roles: true },
        });
        return user.roles.map((role) => role.name);
      };

      expect(await signUp('founder@google-founded.test')).toEqual([
        SystemRoleName.ORG_ADMIN,
      ]);
      // Google's verified claim gets no exception: the domain waits for
      // settings, as a password founder's does.
      const founded = await fx.prisma.organization.findUniqueOrThrow({
        where: {
          id: (await accountOf('founder@google-founded.test')).organizationId!,
        },
      });
      expect(founded.allowedEmailDomains).toEqual([]);
      expect(await signUp('joiner@google-joined.test')).toEqual([
        SystemRoleName.END_USER,
      ]);
    });

    it('**26b. a domain match fires the seat alarm on this path too**', async () => {
      // Two sign-up paths that reported seat usage differently would be a
      // difference nobody chose — the same argument the free-tier grants
      // already make one branch over. known-gaps #19.
      const org = await createOrganization(fx.prisma, {
        allowedEmailDomains: ['google-seats.test'],
        maxAgentSeats: 3,
      });

      const firebase = fx.moduleRef.get<{
        verifyGoogleIdToken: (t: string) => Promise<unknown>;
      }>(
        (await import('../../src/modules/firebase/firebase.service'))
          .FirebaseService,
      );
      jest.spyOn(firebase, 'verifyGoogleIdToken').mockResolvedValue({
        email: 'joiner@google-seats.test',
        fullName: 'Google Joiner',
        avatarUrl: null,
        emailVerified: true,
      });

      const alertOnSeats = jest
        .spyOn(fx.moduleRef.get(OrganizationsService), 'alertOnSeats')
        .mockResolvedValue(undefined);

      try {
        await auth.googleSignIn({ idToken: 'stub' }, requestOrigin());

        expect(alertOnSeats).toHaveBeenCalledTimes(1);
        expect(alertOnSeats).toHaveBeenCalledWith(org.id, 3);
      } finally {
        alertOnSeats.mockRestore();
      }
    });

    it('a Google-created account cannot then log in with a password', async () => {
      const { org } = await seedTenantWithUser(fx.prisma);
      // Not bound, for the same reason: the row must EXIST for the login
      // below to find it, and nothing here needs the object.
      await fx.prisma.user.create({
        data: {
          email: 'oauth-only@google-signin.test',
          fullName: 'OAuth Only',
          organizationId: org.id,
          passwordHash: null,
        },
      });

      await expectRpc(
        auth.login(
          { email: 'oauth-only@google-signin.test', password: TEST_PASSWORD },
          requestOrigin(),
        ),
        status.UNAUTHENTICATED,
      );
    });
  });

  // ---------------------------------------------------------------- fixtures

  describe('fixture sanity', () => {
    it('addMember grants a real seeded system role, not a look-alike', async () => {
      const { org } = await seedTenantWithUser(fx.prisma);
      const admin = await addMember(fx.prisma, org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });

      const withRoles = await fx.prisma.user.findUniqueOrThrow({
        where: { id: admin.id },
        include: { roles: true },
      });
      expect(withRoles.roles[0].organizationId).toBeNull();
      expect(withRoles.roles[0].isSystemRole).toBe(true);
    });

    it('hashTestPassword produces a hash the service accepts', async () => {
      const hash = await hashTestPassword();
      const { user } = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: hash },
      });

      await expect(
        auth.login(
          { email: user.email, password: TEST_PASSWORD },
          requestOrigin(),
        ),
      ).resolves.toMatchObject({ requiresTwoFactor: false });
    });

    it('sessions service is reachable for the sessions suite', () => {
      expect(sessions).toBeDefined();
    });
  });
});
