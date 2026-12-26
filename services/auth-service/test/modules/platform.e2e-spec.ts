import { expectRpc } from '@synapsedesk/testing/rpc';
import {
  DOMAIN_TAKEN_MESSAGE,
  SLUG_TAKEN_MESSAGE,
} from '../../src/modules/organizations/organizations.service';
import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  OrgStatus as ProtoOrgStatus,
  toProtoOrgStatus,
} from '@synapsedesk/grpc-proto';
import {
  RefusalCode,
  EmailTemplateName,
  ORG_STATUS_TRANSITIONS,
  OrgStatus,
  SystemRoleName,
  limitAlertStateKey,
  quotaCounterKey,
  OrgStatusSource,
} from '@synapsedesk/contracts';
import { compareAlphabetically } from '@synapsedesk/core';
import {
  JetStreamPublisher,
  LimitAlertGenerations,
  LimitAlertPublisher,
} from '@synapsedesk/nest-common';
import {
  refusalOf,
  E2eFixture,
  bootstrapE2eTest,
  pageRequest,
  requestOrigin,
  superAdminContext,
} from '../utils';
import {
  addMember,
  createDeviceSession,
  createInvitation,
  createOrganization,
  seedTenantWithUser,
} from '../factories';
import type Redis from 'ioredis';
import { PlatformService } from '../../src/modules/platform/platform.service';
import { AuthService } from '../../src/modules/auth/auth.service';
import { LIMIT_ALERT_REDIS } from '../../src/modules/limit-alerts/limit-alerts.module';

describe('Platform (e2e)', () => {
  let fx: E2eFixture;
  let platform: PlatformService;
  let ctx: ReturnType<typeof superAdminContext>;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    platform = fx.moduleRef.get(PlatformService);
  });

  beforeEach(async () => {
    await fx.reset();
    const superAdmin = await fx.prisma.user.findFirstOrThrow({
      where: { isSuperAdmin: true },
    });
    ctx = superAdminContext(superAdmin.id);
  });

  afterAll(() => fx.close());

  // ------------------------------------------------------- tenant creation

  describe('resolveAuditNames', () => {
    it('names people, organizations and plans, deleted ones too, and skips unknown ids', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { deletedAt: new Date() },
      });
      const plan = await fx.prisma.subscriptionPlan.findFirstOrThrow({
        where: { deletedAt: null },
      });
      const unknown = '00000000-0000-4000-8000-000000000000';

      const names = await platform.resolveAuditNames(
        {
          userIds: [t.user.id, unknown],
          organizationIds: [t.org.id],
          planIds: [plan.id],
        },
        ctx,
      );

      expect(names).toEqual({
        users: { [t.user.id]: t.user.fullName },
        organizations: { [t.org.id]: t.org.name },
        plans: { [plan.id]: plan.name },
      });
    });
  });

  describe('getOrganization', () => {
    it('names the plan, and whether Stripe grants it', async () => {
      const plan = await fx.prisma.subscriptionPlan.findFirstOrThrow({
        where: { deletedAt: null },
      });
      const stripe = await seedTenantWithUser(fx.prisma, {
        organization: {
          plan: { connect: { id: plan.id } },
          stripeSubscriptionId: `sub_${Date.now()}`,
        },
      });
      const assigned = await seedTenantWithUser(fx.prisma, {
        organization: { plan: { connect: { id: plan.id } } },
      });
      const none = await seedTenantWithUser(fx.prisma);

      const read = (id: string) =>
        platform.getOrganization({ organizationId: id });

      expect(await read(stripe.org.id)).toMatchObject({
        planName: plan.name,
        billedThroughStripe: true,
      });
      expect(await read(assigned.org.id)).toMatchObject({
        planName: plan.name,
        billedThroughStripe: false,
      });
      const bare = await read(none.org.id);
      expect(bare.planName).toBeUndefined();
      expect(bare.billedThroughStripe).toBe(false);
      // A new organization's status starts when it's created.
      expect(bare.statusChangedAt).toBeDefined();
    });

    it('says whether the plan is assigned and the limits pinned', async () => {
      const agreement = await fx.prisma.subscriptionPlan.create({
        data: {
          name: `Agreement ${Date.now()}`,
          stripeProductId: null,
          maxAgentSeats: 60,
          maxStorageBytes: 1024n ** 3n,
          monthlyAiTokenBudget: 1_000_000n,
          aiModelTier: 'FAST',
          maxDocumentBytes: 1024n ** 2n,
          maxAttachmentBytes: 1024n ** 2n,
          maxDocumentUploads: 100,
          maxAnalyticsRangeDays: 30,
        },
      });
      const free = await fx.prisma.subscriptionPlan.findFirstOrThrow({
        where: { name: 'Free', deletedAt: null },
      });
      const assigned = await seedTenantWithUser(fx.prisma, {
        organization: { plan: { connect: { id: agreement.id } } },
      });
      const onFree = await seedTenantWithUser(fx.prisma, {
        organization: { plan: { connect: { id: free.id } } },
      });

      const read = (id: string) =>
        platform.getOrganization({ organizationId: id });
      expect(await read(assigned.org.id)).toMatchObject({
        planAssigned: true,
        entitlementsPinned: false,
      });
      expect((await read(onFree.org.id)).planAssigned).toBe(false);

      const pinned = await platform.updateOrganization(
        { organizationId: onFree.org.id, entitlementsPinned: true },
        ctx,
      );
      expect(pinned.entitlementsPinned).toBe(true);
    });
  });

  describe('getOrganizationUsage', () => {
    it('reads an organization’s seats and AI allowance by id', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10, monthlyAiTokenBudget: 10_000_000n },
      });
      // A pending invitation holds a seat, as the seat meter counts it.
      await createInvitation(fx.prisma, t.org.id);
      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      const redis = fx.moduleRef.get<Redis>(LIMIT_ALERT_REDIS);
      const key = quotaCounterKey(org.id, org.billingCycleStart);
      await redis.set(key, '2500000');

      try {
        const usage = await platform.getOrganizationUsage(
          { organizationId: org.id },
          ctx,
        );

        expect(usage.seats).toEqual({ available: true, used: 2, limit: 10 });
        expect(usage.aiTokens).toEqual({
          available: true,
          used: 2_500_000,
          limit: 10_000_000,
        });
      } finally {
        await redis.del(key);
      }
    });

    it('an unknown organization is NOT_FOUND', async () => {
      await expectRpc(
        platform.getOrganizationUsage(
          { organizationId: '00000000-0000-4000-8000-000000000000' },
          ctx,
        ),
        status.NOT_FOUND,
      );
    });
  });

  describe('createOrganization', () => {
    it('4. the tenant and its first Org Admin are created in ONE transaction', async () => {
      // Half of this succeeding is worse than both failing: an organization
      // nobody can administer, with no in-product path to a first admin.
      const result = await platform.createOrganization(
        {
          name: 'Contoso',
          slug: 'contoso',
          adminEmail: 'admin@contoso.test',
          adminFullName: 'Contoso Admin',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );

      const admin = await fx.prisma.user.findFirstOrThrow({
        where: { email: 'admin@contoso.test' },
        include: { roles: true },
      });
      expect(admin.organizationId).toBe(result.organization!.organization!.id);
      expect(admin.roles.map((r) => r.name)).toEqual([
        SystemRoleName.ORG_ADMIN,
      ]);
    });

    it('4e. a new workspace allows no email domain: a list is refused, and nothing is created', async () => {
      // A domain joins an allowlist on its admin's verified address there, and
      // nobody creating a tenant has one: the new admin's address is unproven.
      const error = await platform
        .createOrganization(
          {
            name: 'Contoso',
            slug: 'contoso',
            adminEmail: 'admin@contoso.test',
            adminFullName: 'Contoso Admin',
            allowedEmailDomains: ['contoso.test'],
          },
          ctx,
          requestOrigin(),
        )
        .then(
          () => undefined,
          (rejection: unknown) => rejection,
        );

      expect(error).toBeInstanceOf(RpcException);
      expect((error as RpcException).getError()).toEqual({
        code: status.INVALID_ARGUMENT,
        message:
          "A new workspace can't allow an email domain yet: its admin allows one in settings, once their address there is verified.",
      });
      expect(
        await fx.prisma.organization.count({ where: { slug: 'contoso' } }),
      ).toBe(0);
    });

    it('4c. the admin is emailed a welcome link: 7 days, sets the password, verifies the address', async () => {
      const result = await platform.createOrganization(
        {
          name: 'Contoso',
          slug: 'contoso',
          adminEmail: 'admin@contoso.test',
          adminFullName: 'Contoso Admin',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );

      expect(fx.notifications.sendEmail).toHaveBeenCalledTimes(1);
      const [command] = fx.notifications.sendEmail.mock.calls[0] as [
        {
          template: string;
          to: string;
          data: {
            organizationName: string;
            setPasswordUrl: string;
            expiresInDays: number;
          };
        },
      ];
      expect(command).toMatchObject({
        template: EmailTemplateName.ORGANIZATION_CREATED,
        to: 'admin@contoso.test',
        data: { organizationName: 'Contoso', expiresInDays: 7 },
      });

      // Day 6 works, day 8 doesn't: the row's horizon, read back.
      const row = await fx.prisma.passwordResetToken.findFirstOrThrow({
        where: { userId: result.admin!.id },
      });
      const DAY = 24 * 60 * 60 * 1000;
      expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY);
      expect(row.expiresAt.getTime()).toBeLessThan(Date.now() + 8 * DAY);

      const token = new URL(command.data.setPasswordUrl).searchParams.get(
        'token',
      )!;
      const auth = fx.moduleRef.get(AuthService);
      await auth.resetPassword({ token, newPassword: 'Welcome-Passw0rd!' });

      const admin = await fx.prisma.user.findUniqueOrThrow({
        where: { id: result.admin!.id },
      });
      expect(admin.isEmailVerified).toBe(true);
      await expect(
        auth.login(
          { email: 'admin@contoso.test', password: 'Welcome-Passw0rd!' },
          requestOrigin(),
        ),
      ).resolves.toMatchObject({ requiresTwoFactor: false });
    });

    it('4d. a taken address or domain is named in the refusal', async () => {
      await platform.createOrganization(
        {
          name: 'Contoso',
          slug: 'contoso',
          domain: 'contoso.test',
          adminEmail: 'first@contoso.test',
          adminFullName: 'First',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );
      const again = (over: { slug: string; domain?: string }) =>
        platform.createOrganization(
          {
            name: 'Contoso Again',
            adminEmail: 'second@contoso.test',
            adminFullName: 'Second',
            allowedEmailDomains: [],
            ...over,
          },
          ctx,
          requestOrigin(),
        );

      expect(await refusalOf(again({ slug: 'contoso' }))).toEqual({
        code: status.ALREADY_EXISTS,
        message: SLUG_TAKEN_MESSAGE,
        details: { code: RefusalCode.SLUG_TAKEN },
      });
      expect(
        await refusalOf(again({ slug: 'contoso-2', domain: 'contoso.test' })),
      ).toEqual({
        code: status.ALREADY_EXISTS,
        message: DOMAIN_TAKEN_MESSAGE,
        details: { code: RefusalCode.DOMAIN_TAKEN },
      });
    });

    it('4b. a duplicate slug rolls the WHOLE thing back — no orphan admin', async () => {
      // The atomicity proof. A failure at the second write must not leave the
      // first one committed.
      await platform.createOrganization(
        {
          name: 'Contoso',
          slug: 'contoso',
          adminEmail: 'first@contoso.test',
          adminFullName: 'First',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );

      await expectRpc(
        platform.createOrganization(
          {
            name: 'Contoso Again',
            slug: 'contoso',
            adminEmail: 'second@contoso.test',
            adminFullName: 'Second',
            allowedEmailDomains: [],
          },
          ctx,
          requestOrigin(),
        ),
        status.ALREADY_EXISTS,
      );

      expect(
        await fx.prisma.user.count({ where: { email: 'second@contoso.test' } }),
      ).toBe(0);
      expect(
        await fx.prisma.organization.count({ where: { slug: 'contoso' } }),
      ).toBe(1);
    });

    it('4c. the grant moves roles.user_assigned', async () => {
      // Routed through RolesService rather than a bare `connect`, so the counter
      // that gates role deletion cannot drift on the platform path.
      const before = await fx.prisma.role.findFirstOrThrow({
        where: { name: SystemRoleName.ORG_ADMIN, organizationId: null },
      });

      await platform.createOrganization(
        {
          name: 'Counted',
          slug: 'counted',
          adminEmail: 'admin@counted.test',
          adminFullName: 'Counted Admin',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );

      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: before.id },
      });
      expect(after.userAssigned).toBe(before.userAssigned + 1);
    });

    it('a new tenant starts PENDING_ONBOARDING with usable quotas', async () => {
      // Absent quota fields must take the schema default rather than 0 — a
      // tenant created with zero seats could never be used.
      const result = await platform.createOrganization(
        {
          name: 'Defaults',
          slug: 'defaults',
          adminEmail: 'admin@defaults.test',
          adminFullName: 'Admin',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );

      const org = result.organization!.organization!;
      expect(org.status).toBe(toProtoOrgStatus(OrgStatus.PENDING_ONBOARDING));
      expect(org.maxAgentSeats).toBeGreaterThan(0);
    });
  });

  // ---------------------------------------------------- the lifecycle machine

  describe('setOrganizationStatus', () => {
    it('2. every status transition is legal or 409 — the full 4x4 matrix', async () => {
      // Table-driven over every combination, so a future edit to
      // ORG_STATUS_TRANSITIONS is checked in both directions rather than only for
      // the cases someone remembered to write.
      const all = Object.values(OrgStatus);

      for (const from of all) {
        for (const to of all) {
          const org = await createOrganization(fx.prisma, { status: from });
          const legal = ORG_STATUS_TRANSITIONS[from].includes(to);

          if (legal) {
            const result = await platform.setOrganizationStatus(
              {
                organizationId: org.id,
                status: toProtoOrgStatus(to),
                reason: 'matrix test',
              },
              ctx,
            );
            expect(result.organization!.status).toBe(toProtoOrgStatus(to));
            // Recorded as the platform's, so billing can't lift it.
            await expect(
              fx.prisma.organization
                .findUniqueOrThrow({ where: { id: org.id } })
                .then((row) => row.statusSource),
            ).resolves.toBe(OrgStatusSource.PLATFORM);
          } else {
            expect(
              await refusalOf(
                platform.setOrganizationStatus(
                  {
                    organizationId: org.id,
                    status: toProtoOrgStatus(to),
                    reason: 'matrix test',
                  },
                  ctx,
                ),
              ),
            ).toMatchObject({
              code: status.ABORTED,
              details: { code: RefusalCode.STATUS_CHANGE_REFUSED },
            });
            const unchanged = await fx.prisma.organization.findUniqueOrThrow({
              where: { id: org.id },
            });
            expect(unchanged.status).toBe(from);
          }
        }
      }
    });

    it('2b. an UNSET status is INVALID_ARGUMENT, not ABORTED', async () => {
      // Different failure, different code: ABORTED means "legal value, wrong
      // moment" and a client may retry it; this one will never work.
      //
      // This used to send the string 'NONSENSE'. Since `status` became a proto
      // enum it cannot: an unknown value is rejected by the WIRE before the
      // handler runs, which is the stronger gate conventions §7.3 asks for and
      // is no longer expressible as a test. What survives is proto3's zero
      // value — "the field was not set" — which is the one invalid input a
      // client can still send.
      const org = await createOrganization(fx.prisma, {
        status: OrgStatus.ACTIVE,
      });

      await expectRpc(
        platform.setOrganizationStatus(
          {
            organizationId: org.id,
            status: ProtoOrgStatus.ORG_STATUS_UNSPECIFIED,
            reason: 'x',
          },
          ctx,
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('2c. freezing revokes every session in that tenant, immediately', async () => {
      // Losing access is immediate; regaining it needs no session surgery, which
      // is why only the FROZEN branch does this.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE },
      });
      const other = await addMember(fx.prisma, t.org.id);
      await createDeviceSession(fx.prisma, t.user.id);
      await createDeviceSession(fx.prisma, other.id);

      await platform.setOrganizationStatus(
        {
          organizationId: t.org.id,
          status: toProtoOrgStatus(OrgStatus.FROZEN),
          reason: 'abuse',
        },
        ctx,
      );

      expect(
        await fx.prisma.deviceSession.count({
          where: { userId: { in: [t.user.id, other.id] } },
        }),
      ).toBe(0);
    });

    it('2c2. the change answers how many sessions it ended, and when the status changed', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE },
      });
      const other = await addMember(fx.prisma, t.org.id);
      await createDeviceSession(fx.prisma, t.user.id);
      await createDeviceSession(fx.prisma, other.id);
      const before = new Date(Date.now() - 1000);
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { statusChangedAt: before },
      });

      const result = await platform.setOrganizationStatus(
        {
          organizationId: t.org.id,
          status: toProtoOrgStatus(OrgStatus.FROZEN),
          reason: 'abuse',
        },
        ctx,
      );

      expect(result.revokedSessionCount).toBe(2);
      const changed = (
        await fx.prisma.organization.findUniqueOrThrow({
          where: { id: t.org.id },
        })
      ).statusChangedAt!;
      expect(changed.getTime()).toBeGreaterThan(before.getTime());
      expect(result.statusChangedAt?.seconds).toBe(
        Math.floor(changed.getTime() / 1000),
      );
    });

    it('2c3. a write that leaves the status alone leaves its date alone', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.SUSPENDED_PAST_DUE },
      });
      const since = new Date('2026-09-01T00:00:00Z');
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { statusChangedAt: since },
      });

      // As the Stripe webhook does: rewrite the same status with other fields.
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { status: OrgStatus.SUSPENDED_PAST_DUE, name: 'Renamed' },
      });

      const row = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(row.statusChangedAt).toEqual(since);
    });

    it('2d. unfreezing does NOT touch sessions', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.FROZEN },
      });
      await createDeviceSession(fx.prisma, t.user.id);

      await platform.setOrganizationStatus(
        {
          organizationId: t.org.id,
          status: toProtoOrgStatus(OrgStatus.ACTIVE),
          reason: 'resolved',
        },
        ctx,
      );

      expect(
        await fx.prisma.deviceSession.count({ where: { userId: t.user.id } }),
      ).toBe(1);
    });

    it('2e. freezing another tenant leaves this one signed in', async () => {
      const frozen = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE },
      });
      const untouched = await seedTenantWithUser(fx.prisma);
      await createDeviceSession(fx.prisma, untouched.user.id);

      await platform.setOrganizationStatus(
        {
          organizationId: frozen.org.id,
          status: toProtoOrgStatus(OrgStatus.FROZEN),
          reason: 'abuse',
        },
        ctx,
      );

      expect(
        await fx.prisma.deviceSession.count({
          where: { userId: untouched.user.id },
        }),
      ).toBe(1);
    });
  });

  // ------------------------------------------------------------------ quotas

  describe('updateOrganization / resetBillingCycle', () => {
    it('a slug with a doubled hyphen is rejected', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        platform.updateOrganization(
          { organizationId: t.org.id, slug: 'acme--corp' },
          ctx,
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('**an organization whose stored slug breaks the rule can still be edited when the slug is not in the request**', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const legacy = `legacy--${t.org.id.slice(0, 8)}`;
      await fx.prisma.organization.update({
        where: { id: t.org.id },
        data: { slug: legacy },
      });

      const result = await platform.updateOrganization(
        { organizationId: t.org.id, maxAgentSeats: 100 },
        ctx,
      );

      expect([
        result.organization!.maxAgentSeats,
        result.organization!.slug,
      ]).toEqual([100, legacy]);
    });

    it('the platform CAN change quotas — the thing the tenant endpoint may not', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });

      const result = await platform.updateOrganization(
        { organizationId: t.org.id, maxAgentSeats: 100 },
        ctx,
      );

      expect(result.organization!.maxAgentSeats).toBe(100);
    });

    it('the audit row records the domain and both bigint limits, before and after', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxStorageBytes: 50n * 1024n ** 3n },
      });
      fx.audit.record.mockClear();

      await platform.updateOrganization(
        {
          organizationId: t.org.id,
          domain: 'audited-domain.example.test',
          maxStorageBytes: 100 * 1024 ** 3,
          monthlyAiTokenBudget: 30_000_000,
        },
        ctx,
      );

      const [[, event]] = fx.audit.record.mock.calls;
      expect(event.metadata).toMatchObject({
        before: { domain: null, maxStorageBytes: 50 * 1024 ** 3 },
        after: {
          domain: 'audited-domain.example.test',
          maxStorageBytes: 100 * 1024 ** 3,
          monthlyAiTokenBudget: 30_000_000,
        },
      });
      expect(() => JSON.stringify(event)).not.toThrow();
    });

    it('**refuses what is not a domain**, as the tenant’s own update does, and keeps the old one', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { domain: 'kept.example.test' },
      });

      await expectRpc(
        platform.updateOrganization(
          { organizationId: t.org.id, domain: 'not a domain' },
          ctx,
        ),
        status.INVALID_ARGUMENT,
      );

      const { domain } = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(domain).toBe('kept.example.test');
    });

    it('a taken domain names the domain, as the tenant’s own update does', async () => {
      const other = await seedTenantWithUser(fx.prisma);
      await fx.prisma.organization.update({
        where: { id: other.org.id },
        data: { domain: 'platform-taken.example.test' },
      });
      const t = await seedTenantWithUser(fx.prisma);

      const update = platform.updateOrganization(
        { organizationId: t.org.id, domain: 'platform-taken.example.test' },
        ctx,
      );

      expect(await refusalOf(update)).toEqual({
        code: status.ALREADY_EXISTS,
        message: DOMAIN_TAKEN_MESSAGE,
        details: { code: RefusalCode.DOMAIN_TAKEN },
      });
    });

    it('resetting the billing cycle moves the metering window forward', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { billingCycleStart: new Date('2020-01-01T00:00:00Z') },
      });

      await platform.resetBillingCycle(
        { organizationId: t.org.id, reason: 'incident make-good' },
        ctx,
      );

      const org = await fx.prisma.organization.findUniqueOrThrow({
        where: { id: t.org.id },
      });
      expect(org.billingCycleStart.getFullYear()).toBeGreaterThan(2020);
    });
  });

  // ------------------------------------------------------- offboard / restore

  describe('offboardOrganization / restoreOrganization', () => {
    it('offboarding soft-deletes the tenant and restore brings it back', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await platform.offboardOrganization(
        { organizationId: t.org.id, reason: 'churned' },
        ctx,
      );
      expect(
        (
          await fx.prisma.organization.findUniqueOrThrow({
            where: { id: t.org.id },
          })
        ).deletedAt,
      ).not.toBeNull();

      await platform.restoreOrganization({ organizationId: t.org.id }, ctx);
      expect(
        (
          await fx.prisma.organization.findUniqueOrThrow({
            where: { id: t.org.id },
          })
        ).deletedAt,
      ).toBeNull();
    });

    it('**offboard → restore → re-cross publishes a DIFFERENT event id**', async () => {
      // The central rule of the alarm's design, tested against the operation
      // most likely to break it. Domain E's `notifications` live in ANOTHER
      // database, which offboarding does not touch: a generation reset here
      // would republish an id the permanent partial index already holds, and
      // that dimension would go silent for that tenant forever — the exact
      // failure the generation exists to prevent, produced by the cleanup that
      // looks like tidiness.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });
      const alerts = fx.moduleRef.get(LimitAlertPublisher);
      const publish = jest
        .spyOn(fx.moduleRef.get(JetStreamPublisher), 'publish')
        .mockImplementation(() => undefined);

      try {
        // Cross 80%, recover, and cross again — one recovery, one generation.
        await alerts.evaluate(t.org.id, 'seats', 9, 10);
        await alerts.evaluate(t.org.id, 'seats', 1, 10);

        await platform.offboardOrganization(
          { organizationId: t.org.id, reason: 'churned' },
          ctx,
        );
        await platform.restoreOrganization({ organizationId: t.org.id }, ctx);

        await alerts.evaluate(t.org.id, 'seats', 9, 10);

        const ids = publish.mock.calls
          .map(([, command]) => (command as { eventId: string }).eventId)
          .filter((eventId) => eventId.startsWith('limit:'));

        // Two crossings of the same threshold, and the ids differ.
        expect(ids).toHaveLength(2);
        expect(new Set(ids).size).toBe(2);
      } finally {
        publish.mockRestore();
      }
    });

    it('…and offboarding clears the LEVEL while leaving the generation', async () => {
      // Two adjacent pieces of state with different lifetimes, which is the
      // thing a reader is most likely to "tidy" into one. The level is a cache
      // — losing it costs at most one duplicate alert. The generation is the
      // key half of a permanent constraint, so it must outlive the tenant's
      // absence.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 10 },
      });
      const alerts = fx.moduleRef.get(LimitAlertPublisher);
      const redis = fx.moduleRef.get<Redis>(LIMIT_ALERT_REDIS);
      const publish = jest
        .spyOn(fx.moduleRef.get(JetStreamPublisher), 'publish')
        .mockImplementation(() => undefined);

      try {
        await alerts.evaluate(t.org.id, 'seats', 9, 10);
        await alerts.evaluate(t.org.id, 'seats', 1, 10);

        await expect(
          redis.get(limitAlertStateKey(t.org.id, 'seats')),
        ).resolves.not.toBeNull();
        await expect(
          fx.prisma.limitAlertGeneration.count({
            where: { organizationId: t.org.id },
          }),
        ).resolves.toBe(1);

        await platform.offboardOrganization(
          { organizationId: t.org.id, reason: 'churned' },
          ctx,
        );

        await expect(
          redis.get(limitAlertStateKey(t.org.id, 'seats')),
        ).resolves.toBeNull();
        await expect(
          fx.prisma.limitAlertGeneration.count({
            where: { organizationId: t.org.id },
          }),
        ).resolves.toBe(1);
      } finally {
        publish.mockRestore();
      }
    });

    it('a HARD delete leaves no generation row', async () => {
      // The other half of the trade: the rows are kept across a soft delete
      // deliberately, and something has to own them when the tenant is gone for
      // good. `clear` is that owner, and this is the only test that runs it —
      // hard deletion does not exist yet, so without this the method is dead
      // code that would be discovered broken on the day it is wired up.
      const t = await seedTenantWithUser(fx.prisma);
      const generations = fx.moduleRef.get(LimitAlertGenerations);

      await generations.bump(t.org.id, 'seats');
      await expect(
        fx.prisma.limitAlertGeneration.count({
          where: { organizationId: t.org.id },
        }),
      ).resolves.toBe(1);

      await generations.clear(t.org.id);

      await expect(
        fx.prisma.limitAlertGeneration.count({
          where: { organizationId: t.org.id },
        }),
      ).resolves.toBe(0);
    });

    it('a deleted tenant is hidden from the list unless asked for', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      await platform.offboardOrganization(
        { organizationId: t.org.id, reason: 'churned' },
        ctx,
      );

      const hidden = await platform.listOrganizations({
        page: pageRequest(),
        includeDeleted: false,
        status: undefined,
      });
      const shown = await platform.listOrganizations({
        page: pageRequest(),
        includeDeleted: true,
        status: undefined,
      });

      expect(hidden.items.map((i) => i.organization!.id)).not.toContain(
        t.org.id,
      );
      expect(shown.items.map((i) => i.organization!.id)).toContain(t.org.id);
    });
  });

  // --------------------------------------------------------- cross-tenant read

  describe('listUsers', () => {
    it('5. cross-tenant user search carries the tenant on every row', async () => {
      // Without it a Super Admin looking at "alice@example.com" in a list of
      // three identical rows cannot tell which customer they are about to act on.
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedTenantWithUser(fx.prisma);

      const list = await platform.listUsers({
        page: pageRequest(),
        organizationId: '',
        includeDeleted: false,
      });

      const rows = list.items.filter((i) =>
        [a.user.id, b.user.id].includes(i.user!.id),
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.organizationName).toBeTruthy();
      }
      expect(
        // `!` is earned by the toBeTruthy() loop directly above — the proto
        // types this optional, and the bare `.sort()` this replaced was
        // silently sorting a `(string | undefined)[]`.
        rows.map((r) => r.organizationName!).sort(compareAlphabetically),
      ).toEqual([a.org.name, b.org.name].sort(compareAlphabetically));
    });

    it('the platform sees across tenants; a tenant service never would', async () => {
      await seedTenantWithUser(fx.prisma);
      await seedTenantWithUser(fx.prisma);
      await seedTenantWithUser(fx.prisma);

      const list = await platform.listUsers({
        page: pageRequest(),
        organizationId: '',
        includeDeleted: false,
      });

      const orgIds = new Set(
        list.items.map((i) => i.user!.organizationId).filter(Boolean),
      );
      expect(orgIds.size).toBe(3);
    });
  });

  // ------------------------------------------------------------ global roles

  describe('createGlobalRole', () => {
    it('a platform-created role is GLOBAL and a system role', async () => {
      const created = await platform.createGlobalRole(
        {
          name: 'Auditor',
          description: 'Reads audit trails everywhere',
          permissionCodes: ['audit.read'],
        },
        ctx,
      );

      const row = await fx.prisma.role.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(row.organizationId).toBeNull();
      expect(row.isSystemRole).toBe(true);
    });

    it('a duplicate global role name is a 409', async () => {
      // `roles_global_name_key` is partial on `organization_id IS NULL` —
      // Postgres does not treat NULLs as equal, so the composite @@unique cannot
      // catch this on its own.
      await expectRpc(
        platform.createGlobalRole(
          {
            name: SystemRoleName.ORG_ADMIN,
            description: '',
            permissionCodes: [],
          },
          ctx,
        ),
        status.ALREADY_EXISTS,
      );
    });
  });

  // ----------------------------------------------------------------- metrics

  describe('getMetrics', () => {
    it('metrics count tenants by status and seats across the platform', async () => {
      await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE, maxAgentSeats: 10 },
      });
      await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.FROZEN, maxAgentSeats: 5 },
      });

      const metrics = await platform.getMetrics();

      expect(metrics.totalOrganizations).toBe(2);
      expect(metrics.seatsAllocated).toBe(15);
      // A map keyed by status, not a list of {status, count} pairs — a status
      // with no tenants is simply absent rather than reported as a zero.
      expect(metrics.organizationsByStatus).toMatchObject({
        [OrgStatus.ACTIVE]: 1,
        [OrgStatus.FROZEN]: 1,
      });
    });

    it('1b. **Locking a user moves `activeUsers` and NOT `seatsInUse`**', async () => {
      // Two figures with two meanings, and the seats line used to be derived
      // from the activity one. `activeUsers` means "not deleted and not
      // locked", which is right for a figure about activity and wrong for a
      // figure about billing: a tenant with locked users was charged for them
      // and reported as holding fewer seats than the invitation gate refuses
      // against.
      //
      // Locking is self-service and lapses on its own — `ExpiredLockSweep`
      // clears `isLocked` with no human involved — so a lock-excluding seat
      // count rises because a cron job ran.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE, maxAgentSeats: 10 },
      });

      const before = await platform.getMetrics();

      await fx.prisma.user.update({
        where: { id: t.user.id },
        data: { isLocked: true },
      });

      const after = await platform.getMetrics();

      expect(after.activeUsers).toBe(before.activeUsers - 1);
      expect(after.seatsInUse).toBe(before.seatsInUse);
      // Not vacuous: the user really was counted in both to begin with.
      expect(before.activeUsers).toBeGreaterThan(0);
      expect(before.seatsInUse).toBeGreaterThan(0);
    });

    it('5. **Platform seats exclude SUPER ADMINS**', async () => {
      // `seatsInUse` is scoped to one tenant, so it excludes platform staff by
      // construction. Summing across every tenant does not — Super Admins carry
      // `organization_id IS NULL` — and without the predicate this line
      // reported platform accounts as occupied seats beside a `seatsAllocated`
      // computed only from tenants. The rule is "a live user IN A TENANT": one
      // table wider, not one predicate shorter.
      await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE, maxAgentSeats: 10 },
      });

      const before = await platform.getMetrics();

      await fx.prisma.user.create({
        data: {
          email: `extra-admin-${Date.now()}@platform.test`,
          fullName: 'Extra Operator',
          isSuperAdmin: true,
          organizationId: null,
        },
      });

      const after = await platform.getMetrics();

      expect(after.seatsInUse).toBe(before.seatsInUse);
      // The platform-wide user counts DO move — this is a seats question, not
      // a "did the row get written" question.
      expect(after.totalUsers).toBe(before.totalUsers + 1);
      expect(after.activeUsers).toBe(before.activeUsers + 1);
    });
  });

  // ------------------------------------------------------------------- audit

  describe('audit + getOrganization', () => {
    it('3. every platform write records organizationId: null', async () => {
      // A platform act belongs to the platform, not to the customer it touched
      // (RDM) — filing it under the tenant would put an operator action in
      // that customer's own audit trail.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { status: OrgStatus.ACTIVE },
      });

      fx.audit.record.mockClear();

      await platform.createOrganization(
        {
          name: 'Audited',
          slug: 'audited',
          adminEmail: 'admin@audited.test',
          adminFullName: 'Admin',
          allowedEmailDomains: [],
        },
        ctx,
        requestOrigin(),
      );
      await platform.updateOrganization(
        { organizationId: t.org.id, maxAgentSeats: 42 },
        ctx,
      );
      await platform.setOrganizationStatus(
        {
          organizationId: t.org.id,
          status: toProtoOrgStatus(OrgStatus.FROZEN),
          reason: 'test',
        },
        ctx,
      );
      await platform.resetBillingCycle(
        { organizationId: t.org.id, reason: 'incident make-good' },
        ctx,
      );
      await platform.offboardOrganization(
        { organizationId: t.org.id, reason: 'test' },
        ctx,
      );
      await platform.restoreOrganization({ organizationId: t.org.id }, ctx);
      await platform.createGlobalRole(
        { name: 'Audited Role', description: '', permissionCodes: [] },
        ctx,
      );

      expect(fx.audit.record.mock.calls.length).toBeGreaterThanOrEqual(7);
      for (const [, event] of fx.audit.record.mock.calls) {
        expect(event).toHaveProperty('organizationId', null);
      }
    });

    it('an unknown organization id is NOT_FOUND', async () => {
      await expectRpc(
        platform.getOrganization({
          organizationId: '00000000-0000-4000-8000-000000000000',
        }),
        status.NOT_FOUND,
      );
    });
  });

  // ------------------------------------------- organization.status_changed

  describe('organization.status_changed', () => {
    // Every gateway replica closes a frozen tenant's sockets from this event,
    // so each write that moves the status or `deleted_at` must publish it.
    it('a status change publishes the new status', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await platform.setOrganizationStatus(
        {
          organizationId: t.org.id,
          status: toProtoOrgStatus(OrgStatus.FROZEN),
          reason: 'abuse',
        },
        ctx,
      );

      expect(fx.statusChanged).toHaveBeenCalledWith(
        expect.objectContaining({
          id: t.org.id,
          status: OrgStatus.FROZEN,
          deletedAt: null,
        }),
      );
    });

    it('offboarding publishes the organization as deleted, and restoring as not', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await platform.offboardOrganization(
        { organizationId: t.org.id, reason: 'churned' },
        ctx,
      );
      expect(fx.statusChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: t.org.id, deletedAt: expect.any(Date) }),
      );

      await platform.restoreOrganization({ organizationId: t.org.id }, ctx);
      expect(fx.statusChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: t.org.id, deletedAt: null }),
      );
      expect(fx.statusChanged).toHaveBeenCalledTimes(2);
    });
  });
});
