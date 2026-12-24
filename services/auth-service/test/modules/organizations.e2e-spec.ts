import type { UpdateOrganizationSettingsRequest } from '@synapsedesk/grpc-proto';
import { expectRpc } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import type Redis from 'ioredis';
import {
  AuditAction,
  InvitationStatus,
  OrgStatus,
  quotaCounterKey,
  UsageUnavailableReason,
  OrgStatusSource,
} from '@synapsedesk/contracts';
import { LIMIT_ALERT_REDIS } from '../../src/modules/limit-alerts/limit-alerts.module';
import {
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
  superAdminContext,
} from '../utils';
import {
  addMember,
  createDepartment,
  createDeviceSession,
  createInvitation,
  seedTenantWithUser,
} from '../factories';
import {
  DOMAIN_TAKEN_MESSAGE,
  OrganizationsService,
  SLUG_TAKEN_MESSAGE,
} from '../../src/modules/organizations/organizations.service';

describe('Organizations (e2e)', () => {
  let fx: E2eFixture;
  let organizations: OrganizationsService;

  const ctx = (t: { user: { id: string; organizationId: string | null } }) =>
    memberContext(t.user, [
      'organization.read',
      'organization.update',
      'organization.delete',
    ]);

  /**
   * A settings request with the CLEAR flags defaulted off.
   *
   * Three tenant-limit fields each carry a `clear_*` boolean, so a literal that
   * omits them no longer type-checks. Defaulting them here keeps every existing
   * case saying what it is about; a test that means to clear an override passes
   * the flag explicitly.
   */
  const settingsRequest = (
    overrides: Partial<UpdateOrganizationSettingsRequest> = {},
  ): UpdateOrganizationSettingsRequest => ({
    allowedEmailDomains: [],
    replaceAllowedEmailDomains: false,
    clearMaxDocumentBytesOverride: false,
    clearMaxAttachmentBytesOverride: false,
    clearMaxAttachmentsPerMessageOverride: false,
    ...overrides,
  });

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    organizations = fx.moduleRef.get(OrganizationsService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  describe('getCurrentOrganization', () => {
    it('1. the tenant is resolved from the caller context, never from the request', async () => {
      // There is no path or body parameter to spoof — the shape of the RPC is
      // the guarantee. This test pins that: two tenants, the same call, and each
      // caller sees only their own.
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);

      await expect(
        organizations.getCurrentOrganization(ctx(a)),
      ).resolves.toMatchObject({ id: a.org.id });
      await expect(
        organizations.getCurrentOrganization(ctx(b)),
      ).resolves.toMatchObject({ id: b.org.id });
    });

    it('2. a Super Admin gets FAILED_PRECONDITION, not a 500', async () => {
      // `organizationId` is null for a platform operator, so "your organization"
      // is not a question with an answer. Reaching into the query with a null and
      // crashing would be the alternative.
      const superAdmin = await fx.prisma.user.findFirstOrThrow({
        where: { isSuperAdmin: true },
      });

      await expectRpc(
        organizations.getCurrentOrganization(superAdminContext(superAdmin.id)),
        status.FAILED_PRECONDITION,
      );
    });
  });

  describe('resolveTenantAuditNames', () => {
    it("names the caller's own people, departments, roles, invitations, organization and plans — deleted ones too — and nothing from another tenant", async () => {
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);
      const department = await createDepartment(fx.prisma, a.org.id);
      const invitation = await createInvitation(fx.prisma, a.org.id);
      const role = await fx.prisma.role.findFirstOrThrow({
        where: { organizationId: null },
      });
      const plan = await fx.prisma.subscriptionPlan.findFirstOrThrow();
      await fx.prisma.user.update({
        where: { id: a.user.id },
        data: { deletedAt: new Date() },
      });
      const foreignDepartment = await createDepartment(fx.prisma, b.org.id);

      const names = await organizations.resolveTenantAuditNames(
        {
          userIds: [a.user.id, b.user.id],
          departmentIds: [department.id, foreignDepartment.id],
          roleIds: [role.id],
          invitationIds: [invitation.row.id],
          organizationIds: [a.org.id, b.org.id],
          planIds: [plan.id],
        },
        ctx(a),
      );

      expect(names).toEqual({
        users: { [a.user.id]: a.user.fullName },
        departments: { [department.id]: department.name },
        roles: { [role.id]: role.name },
        invitations: { [invitation.row.id]: invitation.row.email },
        organizations: { [a.org.id]: a.org.name },
        plans: { [plan.id]: plan.name },
      });
    });
  });

  describe('updateOrganizationSettings', () => {
    it('3. enabling enforce_two_factor does not lock out an unenrolled admin', async () => {
      // The setting is written, and the account keeps working — the door out is
      // the enrollment challenge (see the two-factor suite), not an exemption here.
      const t = await seedTenantWithUser(fx.prisma);

      const result = await organizations.updateOrganizationSettings(
        settingsRequest({
          enforceTwoFactor: true,
          allowedEmailDomains: [],
          replaceAllowedEmailDomains: false,
        }),
        ctx(t),
      );

      expect(result.enforceTwoFactor).toBe(true);
      const admin = await fx.prisma.user.findUniqueOrThrow({
        where: { id: t.user.id },
      });
      expect(admin.isLocked).toBe(false);
      expect(admin.isTwoFactorEnabled).toBe(false);
    });

    it('3b. a policy change tells the tenant admins', async () => {
      // The recipients are resolved from ROLE grants, not from the caller's token
      // — the point is to tell everyone who can undo the change, not to echo it
      // back to whoever made it. So the fixture's role must actually hold
      // `organization.update`; putting it only in the caller context would find
      // nobody and the test would assert on an empty loop.
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['organization.update'],
      });

      await organizations.updateOrganizationSettings(
        settingsRequest({
          enforceTwoFactor: true,
          allowedEmailDomains: [],
          replaceAllowedEmailDomains: false,
        }),
        ctx(t),
      );

      expect(fx.notifications.sendEmail).toHaveBeenCalled();
    });

    it('3c. the audit row records a cap, before and after, and the event serializes', async () => {
      // "Who lowered the document cap to 5 MB" needs both numbers. The caps
      // are bigint in the row; an unconverted one would throw in the
      // publisher's JSON.stringify after the update had committed.
      const t = await seedTenantWithUser(fx.prisma);
      fx.audit.record.mockClear();

      await organizations.updateOrganizationSettings(
        settingsRequest({ maxDocumentBytesOverride: 5_242_880 }),
        ctx(t),
      );

      const [[, event]] = fx.audit.record.mock.calls;
      expect(event).toMatchObject({
        action: AuditAction.ORGANIZATION_SETTINGS_UPDATED,
        metadata: {
          before: { maxDocumentBytesOverride: null },
          after: { maxDocumentBytesOverride: 5_242_880 },
        },
      });
      expect(() => JSON.stringify(event)).not.toThrow();
    });

    /** A tenant whose admin's address is `email`, verified or not. */
    const adminAt = (email: string, isEmailVerified = true) =>
      seedTenantWithUser(fx.prisma, { user: { email, isEmailVerified } });

    const allow = (
      t: Awaited<ReturnType<typeof adminAt>>,
      allowedEmailDomains: string[],
    ) =>
      organizations.updateOrganizationSettings(
        settingsRequest({
          allowedEmailDomains,
          replaceAllowedEmailDomains: true,
        }),
        ctx(t),
      );

    const refused = async (promise: Promise<unknown>, message: string) => {
      const error = await promise.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        code: status.INVALID_ARGUMENT,
        message,
      });
    };

    const domainsOf = async (t: Awaited<ReturnType<typeof adminAt>>) =>
      (
        await fx.prisma.organization.findUniqueOrThrow({
          where: { id: t.org.id },
        })
      ).allowedEmailDomains;

    it('4. a free-mail domain is refused, even for an admin whose verified address is there', async () => {
      const t = await adminAt('admin@gmail.com');

      await refused(
        allow(t, ['gmail.com']),
        "gmail.com is a public email domain, so it can't be allowed: anyone can get an address there.",
      );
      expect(await domainsOf(t)).toEqual([]);
    });

    it("4a. the stranger's path: a domain the admin holds no address on is refused", async () => {
      // An allowlisted domain sends every later sign-up on it into this tenant,
      // so a tenant pointing at someone else's domain collects their people.
      const t = await adminAt('stranger@stranger.test');

      await refused(
        allow(t, ['victim.test']),
        'You can allow victim.test only once your own address at victim.test is verified.',
      );
      expect(await domainsOf(t)).toEqual([]);
    });

    it("4a2. the admin's own domain is refused while their address is unverified", async () => {
      const t = await adminAt('admin@acme.test', false);

      await refused(
        allow(t, ['acme.test']),
        'You can allow acme.test only once your own address at acme.test is verified.',
      );
      expect(await domainsOf(t)).toEqual([]);
    });

    it('4a3. a verified admin allows their own domain', async () => {
      const t = await adminAt('admin@acme.test');

      const result = await allow(t, ['ACME.test ']);

      expect(result.allowedEmailDomains).toEqual(['acme.test']);
    });

    it('4a4. a domain already on the list stays without proof, so another admin can edit the rest', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { allowedEmailDomains: ['acme.test', 'acme.example'] },
        user: { email: 'second@elsewhere.test', isEmailVerified: true },
      });

      const result = await allow(t, ['acme.test']);

      expect(result.allowedEmailDomains).toEqual(['acme.test']);
    });

    it('4b. a malformed domain IS rejected', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        organizations.updateOrganizationSettings(
          settingsRequest({
            allowedEmailDomains: ['not a domain'],
            replaceAllowedEmailDomains: true,
          }),
          ctx(t),
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('4c. omitting the replace flag leaves the domains alone', async () => {
      // A repeated field arrives as `[]` whether the caller sent an empty list or
      // omitted it. Without the explicit flag, every settings PATCH would wipe
      // the domain allowlist as a side effect.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { allowedEmailDomains: ['keepme.test'] },
      });

      const result = await organizations.updateOrganizationSettings(
        settingsRequest({
          enforceTwoFactor: true,
          allowedEmailDomains: [],
          replaceAllowedEmailDomains: false,
        }),
        ctx(t),
      );

      expect(result.allowedEmailDomains).toEqual(['keepme.test']);
    });
  });

  describe('updateOrganization', () => {
    it('quotas are NOT settable from the tenant-facing update', async () => {
      // A tenant raising its own seat limit is the whole billing model gone.
      // Proven by the SHAPE: there is no field for it, so the only assertion
      // available is that the stored value is untouched by a full profile update.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });

      await organizations.updateOrganization({ name: 'Renamed Co' }, ctx(t));

      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(org.maxAgentSeats).toBe(10);
      expect(org.name).toBe('Renamed Co');
    });
  });

  describe('updateOrganization — a taken address or domain', () => {
    const refusal = async (promise: Promise<unknown>) =>
      (
        (await promise.catch((error: unknown) => error)) as RpcException
      ).getError();

    it('**a taken slug names the address**', async () => {
      const other = await seedTenantWithUser(fx.prisma);
      const t = await seedTenantWithUser(fx.prisma);

      const update = organizations.updateOrganization(
        { slug: other.org.slug },
        ctx(t),
      );

      await expectRpc(update, status.ALREADY_EXISTS);
      expect(await refusal(update)).toMatchObject({
        message: SLUG_TAKEN_MESSAGE,
      });
    });

    it('**a taken domain names the domain**', async () => {
      const other = await seedTenantWithUser(fx.prisma);
      await fx.prisma.organization.update({
        where: { id: other.org.id },
        data: { domain: 'taken.example.test' },
      });
      const t = await seedTenantWithUser(fx.prisma);

      const update = organizations.updateOrganization(
        { domain: 'taken.example.test' },
        ctx(t),
      );

      await expectRpc(update, status.ALREADY_EXISTS);
      expect(await refusal(update)).toMatchObject({
        message: DOMAIN_TAKEN_MESSAGE,
      });
    });
  });

  describe('completeOnboarding / getOnboarding', () => {
    it('5. completing onboarding from any other status is a 409', async () => {
      // It must not double as a way to un-suspend or un-freeze a tenant.
      for (const from of [
        OrgStatus.ACTIVE,
        OrgStatus.SUSPENDED_PAST_DUE,
        OrgStatus.FROZEN,
      ]) {
        const t = await seedTenantWithUser(fx.prisma, {
          organization: { status: from },
        });

        await expectRpc(
          organizations.completeOnboarding({}, ctx(t)),
          status.ABORTED,
        );

        const unchanged = await fx.prisma.organization.findUniqueOrThrow({
          where: { id: t.org.id },
        });
        expect(unchanged.status).toBe(from);
      }
    });

    it('5d. **an unknown stored status refuses finishing without naming it, and changes nothing**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: 'ARCHIVED' },
      });

      const finishing = organizations.completeOnboarding({}, ctx(t));
      await expectRpc(finishing, status.UNAVAILABLE);
      await finishing.catch((error: RpcException) =>
        expect(error.getError()).toMatchObject({
          message:
            "[http:502] This workspace's status can't be read. Contact support",
        }),
      );

      const unchanged = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(unchanged.status).toBe('ARCHIVED');
    });

    it('5b. completing onboarding from PENDING_ONBOARDING with every step done activates the tenant', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.PENDING_ONBOARDING },
      });
      // A verified admin (seeded), a department and a second member.
      await createDepartment(fx.prisma, t.org.id);
      await addMember(fx.prisma, t.org.id);

      const result = await organizations.completeOnboarding({}, ctx(t));

      expect(result.status).toBe(toProtoOrgStatus(OrgStatus.ACTIVE));
      await expect(
        fx.prisma.organization
          .findUniqueOrThrow({ where: { id: t.org.id } })
          .then((row) => row.statusSource),
      ).resolves.toBe(OrgStatusSource.TENANT);
    });

    it('5c. a step still open refuses finishing, names it, and changes nothing', async () => {
      // `canComplete` only says so: a client calling finish directly must not
      // skip the checklist.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.PENDING_ONBOARDING },
      });
      await createDepartment(fx.prisma, t.org.id);

      const finishing = organizations.completeOnboarding({}, ctx(t));
      await expectRpc(finishing, status.FAILED_PRECONDITION);
      await finishing.catch((error: RpcException) =>
        expect(error.getError()).toMatchObject({
          message: 'Finish every setup step first: Invite a colleague',
        }),
      );

      const unchanged = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(unchanged.status).toBe(OrgStatus.PENDING_ONBOARDING);
    });
  });

  describe('getOrganizationUsage / seatsInUse', () => {
    it('6. usage seats and the invitation seat gate count identically', async () => {
      // The parity check the remaining-work doc calls out by name.
      // `seatsInUse()` is now a single function owned by this service, and both
      // callers go through it — this test is what stops a future edit
      // reintroducing a second definition, which is how an invite gets rejected
      // by a counter the usage page says has room.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });
      await addMember(fx.prisma, t.org.id);
      await addMember(fx.prisma, t.org.id);
      await createInvitation(fx.prisma, t.org.id);
      await createInvitation(fx.prisma, t.org.id);

      const usage = await organizations.getOrganizationUsage(ctx(t));
      const direct = await organizations.seatsInUse(fx.prisma, t.org.id);

      // 3 active members (the seeded admin + two) + 2 pending invitations.
      expect(direct).toBe(5);
      expect(usage.seats!.used).toBe(direct);
      expect(usage.seats!.limit).toBe(10);
    });

    it('6b. a pending invitation reserves a seat; an expired or accepted one does not', async () => {
      // Counting only active users would let an admin send 50 invites against 10
      // seats and blow the quota the moment they were accepted. Expiry is what
      // releases the reservation.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });

      const baseline = await organizations.seatsInUse(fx.prisma, t.org.id);

      await createInvitation(fx.prisma, t.org.id);
      expect(await organizations.seatsInUse(fx.prisma, t.org.id)).toBe(
        baseline + 1,
      );

      await createInvitation(fx.prisma, t.org.id, {
        expiresAt: new Date(Date.now() - 1000),
      });
      await createInvitation(fx.prisma, t.org.id, {
        status: InvitationStatus.REVOKED,
      });

      expect(await organizations.seatsInUse(fx.prisma, t.org.id)).toBe(
        baseline + 1,
      );
    });

    it('6c. a soft-deleted member frees their seat', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });
      const leaver = await addMember(fx.prisma, t.org.id);

      const before = await organizations.seatsInUse(fx.prisma, t.org.id);
      await fx.prisma.user.update({
        where: { id: leaver.id },
        data: { deletedAt: new Date() },
      });

      expect(await organizations.seatsInUse(fx.prisma, t.org.id)).toBe(
        before - 1,
      );
    });

    it('6d. storage is the gateway’s to fill: auth sends it unread, with a code', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      const usage = await organizations.getOrganizationUsage(ctx(t));

      expect(usage.storage).toEqual({
        available: false,
        unavailableReason: UsageUnavailableReason.READ_FAILED,
      });
    });

    it('**6e. the AI allowance meter is what the gate charged, against the budget, in micros**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { monthlyAiTokenBudget: 10_000_000n },
      });
      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      const redis = fx.moduleRef.get<Redis>(LIMIT_ALERT_REDIS);
      const key = quotaCounterKey(org.id, org.billingCycleStart);
      await redis.set(key, '2500000');

      try {
        const usage = await organizations.getOrganizationUsage(ctx(t));

        // 25% of the allowance.
        expect(usage.aiTokens).toEqual({
          available: true,
          used: 2_500_000,
          limit: 10_000_000,
        });
      } finally {
        await redis.del(key);
      }
    });

    it('6f. nothing charged yet this cycle is a real zero', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { monthlyAiTokenBudget: 10_000_000n },
      });

      const usage = await organizations.getOrganizationUsage(ctx(t));

      expect(usage.aiTokens).toEqual({
        available: true,
        used: 0,
        limit: 10_000_000,
      });
    });

    it('**6g. an unreadable counter is READ_FAILED, never 0**', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const redis = fx.moduleRef.get<Redis>(LIMIT_ALERT_REDIS);
      const get = jest
        .spyOn(redis, 'get')
        .mockRejectedValue(new Error('Connection is closed.'));

      try {
        const usage = await organizations.getOrganizationUsage(ctx(t));

        expect(usage.aiTokens).toEqual({
          available: false,
          unavailableReason: UsageUnavailableReason.READ_FAILED,
        });
      } finally {
        get.mockRestore();
      }
    });
  });

  describe('deleteOrganization (offboarding)', () => {
    it('7. offboarding freezes the tenant and revokes every member session', async () => {
      // Access must stop at the moment of the request rather than whenever each
      // access token happens to expire.
      const t = await seedTenantWithUser(fx.prisma);
      const other = await addMember(fx.prisma, t.org.id);
      await createDeviceSession(fx.prisma, t.user.id);
      await createDeviceSession(fx.prisma, other.id);
      await createDeviceSession(fx.prisma, other.id);

      const result = await organizations.deleteOrganization(
        { reason: 'Moving to a competitor' },
        ctx(t),
      );

      expect(result.revokedSessionCount).toBe(3);

      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      // FROZEN rather than a `deleted_at` stamp: the row must stay resolvable for
      // the platform to finalize or reverse.
      expect(org.status).toBe(OrgStatus.FROZEN);
      // The tenant's own: billing can't lift it.
      expect(org.statusSource).toBe(OrgStatusSource.TENANT);

      expect(
        await fx.prisma.deviceSession.count({
          where: { userId: { in: [t.user.id, other.id] } },
        }),
      ).toBe(0);
    });

    it("7b. offboarding does not touch another tenant's sessions", async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedTenantWithUser(fx.prisma);
      await createDeviceSession(fx.prisma, theirs.user.id);

      await organizations.deleteOrganization({ reason: 'done' }, ctx(mine));

      expect(
        await fx.prisma.deviceSession.count({
          where: { userId: theirs.user.id },
        }),
      ).toBe(1);
    });
  });

  describe('getOnboarding', () => {
    it('the onboarding checklist is derived live, not stored', async () => {
      // A stored checklist drifts the moment someone deletes the department they
      // just created, and then shows a tick beside something no longer true.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.PENDING_ONBOARDING },
      });

      const before = await organizations.getOnboarding(ctx(t));

      await fx.prisma.department.deleteMany({
        where: { organizationId: t.org.id },
      });

      const after = await organizations.getOnboarding(ctx(t));

      expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
    });
  });

  describe('getOrganizationStatus', () => {
    it('the status lookup reports deletion separately from status', async () => {
      // Collapsing them would hide an offboarded tenant whose status still reads
      // ACTIVE.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE },
      });

      await expect(
        organizations.getOrganizationStatus({ organizationId: t.org.id }),
      ).resolves.toEqual({
        status: toProtoOrgStatus(OrgStatus.ACTIVE),
        deleted: false,
      });

      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { deletedAt: new Date() },
      });

      await expect(
        organizations.getOrganizationStatus({ organizationId: t.org.id }),
      ).resolves.toEqual({
        status: toProtoOrgStatus(OrgStatus.ACTIVE),
        deleted: true,
      });
    });

    it('an unknown organization id is NOT_FOUND, so the gate can fail closed', async () => {
      await expectRpc(
        organizations.getOrganizationStatus({
          organizationId: '00000000-0000-4000-8000-000000000000',
        }),
        status.NOT_FOUND,
      );
    });
  });

  describe('listOrganizationTimezones', () => {
    // **Every consumer of this RPC mocks it.** ticket-service and
    // ingestion-service both `jest.spyOn(...'listOrganizationTimezones')` in
    // their rollup suites, which is right for those tests — they are about
    // bucketing, not about auth-service. The consequence is that without the
    // block below the implementation is executed by nothing, and the mocks
    // would keep agreeing with each other while the real query drifted.

    it('answers MANY tenants in one round trip', async () => {
      // The shape is the point. A rollup resolving one tenant per gRPC call
      // would spend more time asking than aggregating.
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);

      await fx.prisma.organization.update({
        where: { id: a.org.id },
        data: { timezone: 'Asia/Ho_Chi_Minh' },
      });
      await fx.prisma.organization.update({
        where: { id: b.org.id },
        data: { timezone: 'America/New_York' },
      });

      const { items } = await organizations.listOrganizationTimezones({
        organizationIds: [a.org.id, b.org.id],
      });

      expect(items).toHaveLength(2);
      expect(new Map(items.map((i) => [i.organizationId, i.timezone]))).toEqual(
        new Map([
          [a.org.id, 'Asia/Ho_Chi_Minh'],
          [b.org.id, 'America/New_York'],
        ]),
      );
    });

    it('**leaves an unset timezone ABSENT rather than defaulting to UTC**', async () => {
      // The default belongs to the consumer, which already has to handle an id
      // that came back missing entirely. Defaulting in two places is how they
      // eventually disagree — and a tenant silently bucketed into UTC days is
      // the kind of wrong that looks right until someone in Sydney compares a
      // dashboard against their own inbox.
      const t = await seedTenantWithUser(fx.prisma);

      const { items } = await organizations.listOrganizationTimezones({
        organizationIds: [t.org.id],
      });

      expect(items).toHaveLength(1);
      expect(items[0].timezone).toBeUndefined();
      expect(items[0].timezone).not.toBe('UTC');
    });

    it('**omits an unknown or deleted id instead of failing the whole run**', async () => {
      // A tenant offboarded between the job reading its own tables and asking
      // here is an ordinary race. Throwing would lose every other tenant's
      // rollup for that day — one deleted organization taking out the whole
      // window.
      const live = await seedTenantWithUser(fx.prisma);
      const gone = await seedTenantWithUser(fx.prisma);

      await fx.prisma.organization.update({
        where: { id: gone.org.id },
        data: { deletedAt: new Date() },
      });

      const { items } = await organizations.listOrganizationTimezones({
        organizationIds: [
          live.org.id,
          gone.org.id,
          '00000000-0000-4000-8000-000000000000',
        ],
      });

      expect(items.map((i) => i.organizationId)).toEqual([live.org.id]);
    });

    it('an empty ask is an empty answer, not an error', async () => {
      // A rollup over a window in which no tenant was active has nothing to
      // resolve. That is a quiet Sunday, not a fault.
      await expect(
        organizations.listOrganizationTimezones({ organizationIds: [] }),
      ).resolves.toEqual({ items: [] });
    });

    it('de-duplicates ids, so a repeated id cannot double a row', async () => {
      // The job builds its id list from activity rows, where a tenant appears
      // once per bucket. A duplicate reaching the query would return that
      // tenant twice and — for a consumer building a Map — merely waste work,
      // but for one building an array it would skew whatever it counted.
      const t = await seedTenantWithUser(fx.prisma);

      const { items } = await organizations.listOrganizationTimezones({
        organizationIds: [t.org.id, t.org.id, t.org.id],
      });

      expect(items).toHaveLength(1);
    });
  });

  describe('listOrganizationCycles', () => {
    it('**answers a deleted organization as deleted, with no cycle**, and leaves an unknown id out', async () => {
      const live = await seedTenantWithUser(fx.prisma);
      const gone = await seedTenantWithUser(fx.prisma);
      const start = new Date('2026-12-01T00:00:00.000Z');
      await fx.prisma.organization.update({
        where: { id: live.org.id },
        data: { billingCycleStart: start },
      });
      await fx.prisma.organization.update({
        where: { id: gone.org.id },
        data: { billingCycleStart: start, deletedAt: new Date() },
      });

      const { items } = await organizations.listOrganizationCycles({
        organizationIds: [
          live.org.id,
          gone.org.id,
          '00000000-0000-4000-8000-000000000000',
        ],
      });

      expect(new Map(items.map((item) => [item.organizationId, item]))).toEqual(
        new Map([
          [
            live.org.id,
            {
              organizationId: live.org.id,
              deleted: false,
              billingCycleStart: { seconds: start.getTime() / 1000, nanos: 0 },
            },
          ],
          [
            gone.org.id,
            {
              organizationId: gone.org.id,
              deleted: true,
              billingCycleStart: undefined,
            },
          ],
        ]),
      );
    });
  });

  describe('updateOrganization — validation', () => {
    it('an invalid slug is rejected before it reaches the database', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        organizations.updateOrganization({ slug: 'Not A Slug!' }, ctx(t)),
        status.INVALID_ARGUMENT,
      );
    });

    it('a slug with a doubled hyphen is rejected', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        organizations.updateOrganization({ slug: 'acme--corp' }, ctx(t)),
        status.INVALID_ARGUMENT,
      );
    });

    it('**an organization whose stored slug breaks the rule can still be edited when the slug is not in the request**', async () => {
      // Stored slugs are not migrated; only a requested slug is checked.
      const t = await seedTenantWithUser(fx.prisma);
      const legacy = `legacy--${t.org.id.slice(0, 8)}`;
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { slug: legacy },
      });

      await organizations.updateOrganization({ name: 'Renamed Co' }, ctx(t));

      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect([org.name, org.slug]).toEqual(['Renamed Co', legacy]);
    });
  });

  // ------------------------------------------- organization.status_changed

  describe('organization.status_changed', () => {
    it('finishing onboarding publishes ACTIVE', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.PENDING_ONBOARDING },
      });
      await createDepartment(fx.prisma, t.org.id);
      await addMember(fx.prisma, t.org.id);

      await organizations.completeOnboarding({}, ctx(t));

      expect(fx.statusChanged).toHaveBeenCalledWith(
        expect.objectContaining({ id: t.org.id, status: OrgStatus.ACTIVE }),
      );
    });

    it("the tenant's own delete publishes FROZEN", async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await organizations.deleteOrganization({ reason: 'done' }, ctx(t));

      expect(fx.statusChanged).toHaveBeenCalledWith(
        expect.objectContaining({ id: t.org.id, status: OrgStatus.FROZEN }),
      );
    });
  });
});
