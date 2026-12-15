import { randomUUID } from 'node:crypto';
import {
  LIMIT_ALERT_DIMENSIONS,
  OtpPurpose,
  systemContext,
} from '@synapsedesk/contracts';
import { TENANT_RULES } from '../../src/modules/prisma/prisma.service';
import { createOrganization } from '../factories';
import { E2eFixture, bootstrapE2eTest } from '../utils';

/**
 * **Every tenant rule, held on its own.** `tenant-nested.e2e-spec` holds the
 * nested writes; no row read each tenant-owned model directly. Here each one is
 * read as A and as B over one row of each: a tenant sees its own rows, and
 * never the other's.
 */
describe('Every tenant rule of the scoped client (e2e)', () => {
  let fx: E2eFixture;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  afterAll(async () => fx.close());

  beforeEach(async () => fx.reset());

  const later = new Date(Date.now() + 86_400_000);

  /** One of each tenant-owned row in a new organization, unscoped. */
  const seed = async () => {
    const db = fx.prisma;
    const org = await createOrganization(db);
    const organizationId = org.id;
    const user = await db.user.create({
      data: {
        organizationId,
        email: `${randomUUID()}@x.test`,
        fullName: 'Ada',
      },
    });
    const department = await db.department.create({
      data: { organizationId, name: `IT ${randomUUID()}` },
    });
    await db.role.create({
      data: {
        organizationId,
        name: `Agent ${randomUUID()}`,
        createdById: user.id,
      },
    });
    await db.userInvitation.create({
      data: {
        organizationId,
        email: `${randomUUID()}@x.test`,
        tokenHash: randomUUID(),
        expiresAt: later,
      },
    });
    await db.billingEvent.create({
      data: {
        organizationId,
        stripeEventId: `evt_${randomUUID()}`,
        eventType: 'invoice.paid',
        stripeCreatedAt: new Date(),
        payload: {},
      },
    });
    await db.limitAlertGeneration.create({
      data: { organizationId, dimension: LIMIT_ALERT_DIMENSIONS[0] },
    });
    await db.userDepartment.create({
      data: { userId: user.id, departmentId: department.id },
    });
    await db.deviceSession.create({
      data: {
        userId: user.id,
        refreshTokenHash: randomUUID(),
        ipAddress: '10.0.0.1',
        userAgent: 'jest',
        expiresAt: later,
      },
    });
    await db.trustedDevice.create({
      data: { userId: user.id, tokenHash: randomUUID(), trustedUntil: later },
    });
    await db.twoFactorBackupCode.create({
      data: { userId: user.id, codeHash: randomUUID(), expiresAt: later },
    });
    await db.otp.create({
      data: {
        userId: user.id,
        purpose: OtpPurpose.EMAIL_VERIFICATION,
        target: user.email,
        codeHash: randomUUID(),
        expiresAt: later,
      },
    });
    await db.passwordResetToken.create({
      data: { userId: user.id, tokenHash: randomUUID(), expiresAt: later },
    });
    return organizationId;
  };

  /** Each model with a tenant rule, by delegate. */
  const MODELS = {
    Organization: 'organization',
    Department: 'department',
    User: 'user',
    Role: 'role',
    UserInvitation: 'userInvitation',
    BillingEvent: 'billingEvent',
    LimitAlertGeneration: 'limitAlertGeneration',
    UserDepartment: 'userDepartment',
    DeviceSession: 'deviceSession',
    TrustedDevice: 'trustedDevice',
    TwoFactorBackupCode: 'twoFactorBackupCode',
    Otp: 'otp',
    PasswordResetToken: 'passwordResetToken',
  } as const;
  type Model = keyof typeof MODELS;
  type Counter = { count: () => Promise<number> };
  const count = (organizationId: string, model: Model) =>
    (
      fx.prisma.scoped(systemContext(organizationId)) as unknown as Record<
        string,
        Counter
      >
    )[MODELS[model]].count();

  it('every model with a tenant rule has a row here', () => {
    const ruled = Object.entries(TENANT_RULES)
      .filter(([, rule]) => rule.kind !== 'none')
      .map(([model]) => model)
      .sort();

    expect(ruled).toEqual(Object.keys(MODELS).sort());
  });

  it.each(Object.keys(MODELS) as Model[])(
    '**%s**: each tenant reads its own rows and none of the other’s',
    async (model) => {
      const a = await seed();
      const b = await seed();
      // Rows with no tenant: a Super Admin, the system roles, a platform billing
      // event. Only a system role is every tenant's to read.
      await fx.prisma.billingEvent.create({
        data: {
          stripeEventId: `evt_${randomUUID()}`,
          eventType: 'customer.created',
          stripeCreatedAt: new Date(),
          payload: {},
        },
      });
      const globalRoles =
        model === 'Role'
          ? await fx.prisma.role.count({ where: { organizationId: null } })
          : 0;

      await expect(count(a, model)).resolves.toBe(1 + globalRoles);
      await expect(count(b, model)).resolves.toBe(1 + globalRoles);
    },
  );
});
