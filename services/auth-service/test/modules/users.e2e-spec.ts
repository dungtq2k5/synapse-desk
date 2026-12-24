import { OrganizationsService } from '../../src/modules/organizations/organizations.service';
import { randomUUID } from 'node:crypto';
import {
  RefusalCode,
  BATCH_ID_LIMIT,
  SystemRoleName,
} from '@synapsedesk/contracts';
import { compareAlphabetically, withHttpStatus } from '@synapsedesk/core';
import { expectRpc } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  refusalOf,
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
  requestOrigin,
  superuser,
} from '../utils';
import {
  addMember,
  createDepartment,
  createOrganization,
  createRole,
  createTrustedDeviceSession,
  createUserDepartment,
  createUserWithPassword,
  findSystemRole,
  seedForeignTenant,
  seedTenantWithUser,
  TEST_PASSWORD,
} from '../factories';
import { UsersService } from '../../src/modules/users/users.service';
import { NO_SEATS_MESSAGE } from '../../src/modules/organizations/organizations.service';
import { AuthService } from '../../src/modules/auth/auth.service';
import { DepartmentsService } from '../../src/modules/departments/departments.service';
import { flattenPermissionCodes } from '../../src/common/utils';
import { Gender, UserProjection } from '@synapsedesk/grpc-proto';
import { AuditAction } from '@synapsedesk/contracts';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';

describe('Users (e2e)', () => {
  let fx: E2eFixture;
  let users: UsersService;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    users = fx.moduleRef.get(UsersService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  // ------------------------------------------------------------- permissions

  describe('getUserPermissions', () => {
    it('2. getUserPermissions computes what the JWT claim would', async () => {
      // Both must call the same extracted function — this is the guard against
      // the admin view and the token ever disagreeing about what someone can do,
      // which is the hardest class of authorization bug to notice.
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['document.read', 'ticket.read.all'],
      });

      const viaService = await users.getUserPermissions(
        { id: t.user.id },
        superuser(t),
      );

      const rows = await fx.prisma.user.findUniqueOrThrow({
        where: { id: t.user.id },
        select: { roles: { include: { permissions: true } } },
      });
      const viaClaimBuilder = flattenPermissionCodes(rows.roles);

      expect(
        [...viaService.permissionCodes].sort(compareAlphabetically),
      ).toEqual([...viaClaimBuilder].sort(compareAlphabetically));
    });

    it('2b. a foreign user 404s rather than leaking a permission set', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        users.getUserPermissions({ id: theirs.user.id }, superuser(mine)),
        status.NOT_FOUND,
      );
    });

    // ------------------------------------------------------------------ create
  });

  describe('createUser', () => {
    it('3. direct create is seat-gated by the SAME counter as invitations', async () => {
      // A create rejected here must not contradict what the usage page reports.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });
      await addMember(fx.prisma, t.org.id); // seats: 2 of 2

      await expectRpc(
        users.createUser(
          {
            email: 'overflow@seats.test',
            fullName: 'Overflow',
            roleIds: [],
            departmentIds: [],
          },
          superuser(t),
        ),
        status.RESOURCE_EXHAUSTED,
      );
    });

    it('3b. a created account has no password and is not verified', async () => {
      // The honest state: nobody has proved they hold the address, and an
      // admin-chosen password would have to reach the human out of band anyway.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });

      const result = await users.createUser(
        {
          email: 'fresh@create.test',
          fullName: 'Fresh',
          roleIds: [],
          departmentIds: [],
        },
        superuser(t),
      );

      const row = await fx.prisma.user.findUniqueOrThrow({
        where: { id: result.user!.user!.id },
      });
      expect(row.passwordHash).toBeNull();
      expect(row.isEmailVerified).toBe(false);
    });

    it('3c. a created account with no roles given defaults to End User', async () => {
      // Never zero roles: the End User role grants nothing, but existing means
      // every account has something to carry.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });

      const result = await users.createUser(
        {
          email: 'defaulted@create.test',
          fullName: 'Defaulted',
          roleIds: [],
          departmentIds: [],
        },
        superuser(t),
      );

      const row = await fx.prisma.user.findUniqueOrThrow({
        where: { id: result.user!.user!.id },
        include: { roles: true },
      });
      expect(row.roles.map((r) => r.name)).toEqual([SystemRoleName.END_USER]);
    });

    // ------------------------------------------------------------------ delete
  });

  describe('deleteUser', () => {
    it('5. delete revokes every session for the target', async () => {
      // The gap the remaining-work doc named as a real risk: without this an
      // access token issued a second earlier keeps working until it expires.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      await createTrustedDeviceSession(fx.prisma, target.id);
      await createTrustedDeviceSession(fx.prisma, target.id);

      const result = await users.deleteUser({ id: target.id }, superuser(t));

      expect(result.revokedSessionCount).toBe(2);
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: target.id } }),
      ).toBe(0);
    });

    it('5b. delete releases their roles so user_assigned reflects reality', async () => {
      // A deactivated user is not occupying the role, and leaving the count
      // inflated blocks a legitimate role delete forever.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const target = await addMember(fx.prisma, t.org.id, {
        roleIds: [role.id],
      });

      expect(
        (await fx.prisma.role.findUniqueOrThrow({ where: { id: role.id } }))
          .userAssigned,
      ).toBe(1);

      await users.deleteUser({ id: target.id }, superuser(t));

      expect(
        (await fx.prisma.role.findUniqueOrThrow({ where: { id: role.id } }))
          .userAssigned,
      ).toBe(0);
    });

    it('6. deleting yourself is a 409', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        users.deleteUser({ id: t.user.id }, superuser(t)),
        status.ABORTED,
      );
    });

    it('7. deleting the LAST Org Admin is a 409', async () => {
      // Otherwise the tenant becomes unadministrable with no in-product way back
      // — the same failure the founder-role rule prevents, reached from the
      // other direction.
      const t = await seedTenantWithUser(fx.prisma);
      const onlyAdmin = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });

      expect(
        await refusalOf(users.deleteUser({ id: onlyAdmin.id }, superuser(t))),
      ).toMatchObject({
        code: status.ABORTED,
        details: { code: RefusalCode.LAST_ORG_ADMIN },
      });
    });

    it('7b. with a second Org Admin present, the first can go', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const first = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });

      await expect(
        users.deleteUser({ id: first.id }, superuser(t)),
      ).resolves.toBeDefined();
    });

    it('7c. a LOCKED Org Admin does not count as cover', async () => {
      // They cannot sign in, so treating them as an administrator would let the
      // last usable one be removed.
      const t = await seedTenantWithUser(fx.prisma);
      const active = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      // Not assigned: the ROW is the fixture — the whole point of the test is
      // that this admin does not count, so nothing here refers to it again.
      await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
        user: { isLocked: true },
      });

      await expectRpc(
        users.deleteUser({ id: active.id }, superuser(t)),
        status.ABORTED,
      );
    });
  });

  describe('lockUser', () => {
    it('8. lock has the same session-revocation property as delete', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      await createTrustedDeviceSession(fx.prisma, target.id);

      await users.lockUser(
        { id: target.id, reason: 'Suspected compromise' },
        superuser(t),
      );

      expect(
        await fx.prisma.deviceSession.count({ where: { userId: target.id } }),
      ).toBe(0);
      expect(
        (await fx.prisma.user.findUniqueOrThrow({ where: { id: target.id } }))
          .isLocked,
      ).toBe(true);
    });
  });

  describe('restoreUser', () => {
    it('17. restoring into a now-taken address is a 409, not a 500', async () => {
      // Clearing `deleted_at` re-enters `users_org_email_key`, which is partial
      // on `deleted_at IS NULL` — someone may have taken the address meanwhile.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const leaver = await addMember(fx.prisma, t.org.id, {
        user: { email: 'reused@restore.test' },
      });

      await users.deleteUser({ id: leaver.id }, superuser(t));
      await createUserWithPassword(fx.prisma, {
        email: 'reused@restore.test',
        organizationId: t.org.id,
      });

      await expectRpc(
        users.restoreUser({ id: leaver.id }, superuser(t)),
        status.ALREADY_EXISTS,
      );
    });

    it('**17d. restoring at the seat limit is a 402 naming the plan, and they stay deleted**', async () => {
      // The admin and one other hold both seats; the leaver would take a third.
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });
      const leaver = await addMember(fx.prisma, t.org.id);
      await users.deleteUser({ id: leaver.id }, superuser(t));
      await addMember(fx.prisma, t.org.id);

      const refused = users.restoreUser({ id: leaver.id }, superuser(t));

      await expectRpc(refused, status.RESOURCE_EXHAUSTED);
      expect(
        (
          (await refused.catch((error: unknown) => error)) as RpcException
        ).getError(),
      ).toMatchObject({ message: withHttpStatus(402, NO_SEATS_MESSAGE) });
      expect(
        (await fx.prisma.user.findUniqueOrThrow({ where: { id: leaver.id } }))
          .deletedAt,
      ).not.toBeNull();
    });

    it('**17e. a deleted member is still read by id, for their page; changes still 404**', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 50 },
      });
      const leaver = await addMember(fx.prisma, t.org.id);
      await users.deleteUser({ id: leaver.id }, superuser(t));

      const read = await users.getUser({ id: leaver.id }, superuser(t));
      expect(read.user?.id).toBe(leaver.id);
      expect(read.deletedAt).toBeTruthy();
      await expect(
        users.getUserPermissions({ id: leaver.id }, superuser(t)),
      ).resolves.toBeDefined();
      await expectRpc(
        users.lockUser({ id: leaver.id, reason: 'x' }, superuser(t)),
        status.NOT_FOUND,
      );
    });

    it('**17f. restoring fires the seat alarm**, as creating does', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        organization: { maxAgentSeats: 2 },
      });
      const leaver = await addMember(fx.prisma, t.org.id);
      await users.deleteUser({ id: leaver.id }, superuser(t));
      const alarm = jest
        .spyOn(fx.moduleRef.get(OrganizationsService), 'alertOnSeats')
        .mockResolvedValue(undefined);

      await users.restoreUser({ id: leaver.id }, superuser(t));

      expect(alarm.mock.calls).toEqual([[t.org.id, 2]]);
      alarm.mockRestore();
    });

    it('17b. restoring when the address is free succeeds, with no sessions back', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const leaver = await addMember(fx.prisma, t.org.id);
      await createTrustedDeviceSession(fx.prisma, leaver.id);

      await users.deleteUser({ id: leaver.id }, superuser(t));
      const restored = await users.restoreUser({ id: leaver.id }, superuser(t));

      expect(restored.user!.id).toBe(leaver.id);
      // They sign in again — a restored account must not resume a session that
      // was revoked as part of offboarding them.
      expect(
        await fx.prisma.deviceSession.count({ where: { userId: leaver.id } }),
      ).toBe(0);
    });

    it('**17c. a department deleted while the user was gone is not theirs on restore — not in the token either**', async () => {
      // A deleted user keeps their memberships, so a restore returns them to
      // their departments. Only active members count, so a department whose
      // members have all left can be deleted — and the one membership pointing at
      // it must not come back in the login token, where it would decide which
      // tickets the restored user sees.
      const t = await seedTenantWithUser(fx.prisma);
      const leaver = await addMember(fx.prisma, t.org.id);
      const kept = await createDepartment(fx.prisma, t.org.id);
      const gone = await createDepartment(fx.prisma, t.org.id);
      await createUserDepartment(fx.prisma, leaver.id, kept.id, {
        isPrimary: true,
      });
      await createUserDepartment(fx.prisma, leaver.id, gone.id);
      const departments = fx.moduleRef.get(DepartmentsService);
      const admin = memberContext(t.user, [
        'department.read',
        'department.delete',
      ]);

      await users.deleteUser({ id: leaver.id }, superuser(t));

      expect(
        (await departments.getDepartment({ id: gone.id }, admin)).memberCount,
      ).toBe(0);
      await departments.deleteDepartment({ id: gone.id }, admin);

      await users.restoreUser({ id: leaver.id }, superuser(t));

      const login = await fx.moduleRef
        .get(AuthService)
        .login(
          { email: leaver.email, password: TEST_PASSWORD },
          requestOrigin(),
        );
      const claims = JSON.parse(
        Buffer.from(login.accessToken!.split('.')[1], 'base64url').toString(),
      ) as { departmentIds: string[] };
      expect(claims.departmentIds).toEqual([kept.id]);

      expect((await users.getCurrentUser(leaver.id)).departmentIds).toEqual([
        kept.id,
      ]);
    });

    // -------------------------------------------------------------------- 2FA
  });

  describe('resetUserTwoFactor', () => {
    it('9. resetting 2FA clears the secret, the codes AND every trusted device', async () => {
      // Leaving a `trusted_devices` row alive defeats the whole point: the device the
      // reset exists to lock out would still skip the challenge.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id, {
        user: { isTwoFactorEnabled: true, twoFactorSecret: 'stub-secret' },
      });
      await createTrustedDeviceSession(fx.prisma, target.id);
      await fx.prisma.twoFactorBackupCode.create({
        data: {
          userId: target.id,
          codeHash: 'stub-hash',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });

      await users.resetUserTwoFactor({ id: target.id }, superuser(t));

      const row = await fx.prisma.user.findUniqueOrThrow({
        where: { id: target.id },
      });
      expect(row.isTwoFactorEnabled).toBe(false);
      expect(row.twoFactorSecret).toBeNull();
      expect(
        await fx.prisma.twoFactorBackupCode.count({
          where: { userId: target.id },
        }),
      ).toBe(0);
      expect(
        await fx.prisma.trustedDevice.count({ where: { userId: target.id } }),
      ).toBe(0);
    });

    // ------------------------------------------------------------------- roles
  });

  describe('setUserRoles', () => {
    it('10. a role id from another tenant is rejected', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);
      const target = await addMember(fx.prisma, mine.org.id);

      await expectRpc(
        users.setUserRoles(
          { id: target.id, roleIds: [theirs.role.id] },
          superuser(mine),
        ),
        status.NOT_FOUND,
      );
    });

    it('10b. a GLOBAL system role IS accepted', async () => {
      // The other branch, and it fails independently: checking only tenant roles
      // would block every legitimate system-role assignment.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const systemRole = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      await expect(
        users.setUserRoles(
          { id: target.id, roleIds: [systemRole.id] },
          superuser(t),
        ),
      ).resolves.toBeDefined();
    });

    it('**10c. DEMOTING the last Org Admin is refused**', async () => {
      // The third way to remove an administrator, and the least dramatic
      // looking. Delete and lock both refuse it; a role replacement that drops
      // ORG_ADMIN reaches the same end state — a tenant with nobody who can
      // administer it, and no in-product way back.
      const t = await seedTenantWithUser(fx.prisma);
      const onlyAdmin = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      const agent = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      await expectRpc(
        users.setUserRoles(
          { id: onlyAdmin.id, roleIds: [agent.id] },
          superuser(t),
        ),
        status.ABORTED,
      );

      // And nothing moved: the refusal must not leave a half-applied set.
      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: onlyAdmin.id },
        include: { roles: { select: { name: true } } },
      });
      expect(after.roles.map((role) => role.name)).toContain(
        String(SystemRoleName.ORG_ADMIN),
      );
    });

    it('10d. demoting a NON-last Org Admin succeeds', async () => {
      // The guard counts; it does not make the role unremovable.
      const t = await seedTenantWithUser(fx.prisma);
      const first = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      const agent = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      await expect(
        users.setUserRoles({ id: first.id, roleIds: [agent.id] }, superuser(t)),
      ).resolves.toBeDefined();
    });

    it('**10e. a LOCKED Org Admin does not count as cover**', async () => {
      // The same definition of "active" delete and lock use. Two guards that
      // disagreed about who counts would be two rules wearing one name.
      const t = await seedTenantWithUser(fx.prisma);
      const active = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
        user: { isLocked: true },
      });
      const agent = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      await expectRpc(
        users.setUserRoles(
          { id: active.id, roleIds: [agent.id] },
          superuser(t),
        ),
        status.ABORTED,
      );
    });

    it('10f. KEEPING ORG_ADMIN while adding another role is allowed', async () => {
      // The guard fires on the role LEAVING the set, not on the set changing.
      const t = await seedTenantWithUser(fx.prisma);
      const onlyAdmin = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      const orgAdmin = await findSystemRole(
        fx.prisma,
        SystemRoleName.ORG_ADMIN,
      );
      const agent = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      await expect(
        users.setUserRoles(
          { id: onlyAdmin.id, roleIds: [orgAdmin.id, agent.id] },
          superuser(t),
        ),
      ).resolves.toBeDefined();
    });

    it('11. the junction write and the counter move in ONE transaction', async () => {
      // Forced failure after the junction write: the counter must not be left
      // ahead of it. A duplicate role id in the list makes `setUserRoles` throw
      // after it has already computed the diff.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      const before = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });

      await expectRpc(
        users.setUserRoles(
          {
            id: target.id,
            roleIds: [role.id, '00000000-0000-4000-8000-000000000000'],
          },
          superuser(t),
        ),
        status.NOT_FOUND,
      );

      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });
      expect(after.userAssigned).toBe(before.userAssigned);
      expect(
        await fx.prisma.user.findUniqueOrThrow({
          where: { id: target.id },
          include: { roles: true },
        }),
      ).toMatchObject({ roles: [] });
    });

    it('12. the same body twice leaves user_assigned unchanged', async () => {
      // The easiest way this bug ships is a naive `increment` on every call.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      await users.setUserRoles(
        { id: target.id, roleIds: [role.id] },
        superuser(t),
      );
      const afterFirst = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });

      await users.setUserRoles(
        { id: target.id, roleIds: [role.id] },
        superuser(t),
      );
      const afterSecond = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });

      expect(afterFirst.userAssigned).toBe(1);
      expect(afterSecond.userAssigned).toBe(1);
    });

    it('12b. removing a role decrements it', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      await users.setUserRoles(
        { id: target.id, roleIds: [role.id] },
        superuser(t),
      );
      await users.setUserRoles({ id: target.id, roleIds: [] }, superuser(t));

      expect(
        (await fx.prisma.role.findUniqueOrThrow({ where: { id: role.id } }))
          .userAssigned,
      ).toBe(0);
    });

    it('13. an actor cannot grant a permission they do not hold', async () => {
      // The no-escalation rule. Without it, anyone with `user.role.assign` is one
      // request away from granting themselves Org Admin — which makes that
      // permission equivalent to full tenant control.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const powerfulRole = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
        permissionCodes: ['organization.update'],
      });

      const limitedActor = memberContext(t.user, [
        'user.role.assign',
        'user.read',
      ]);

      await expectRpc(
        users.setUserRoles(
          { id: target.id, roleIds: [powerfulRole.id] },
          limitedActor,
        ),
        status.PERMISSION_DENIED,
      );

      expect(
        await fx.prisma.user.findUniqueOrThrow({
          where: { id: target.id },
          include: { roles: true },
        }),
      ).toMatchObject({ roles: [] });
    });

    it('13b. an actor CAN grant a role whose permissions they hold', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
        permissionCodes: ['document.read'],
      });

      const actor = memberContext(t.user, [
        'user.role.assign',
        'document.read',
      ]);

      await expect(
        users.setUserRoles({ id: target.id, roleIds: [role.id] }, actor),
      ).resolves.toBeDefined();
    });

    // ------------------------------------------------------------- departments
  });

  describe('setUserDepartments', () => {
    it('14. ZERO primaries in a non-empty set is a 400', async () => {
      // Zero is as invalid as two: the partial unique index only catches "two",
      // so a submission with no primary would be accepted and silently leave the
      // user with no ticket routing and no document scope.
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const a = await createDepartment(fx.prisma, t.org.id);
      const b = await createDepartment(fx.prisma, t.org.id);

      await expectRpc(
        users.setUserDepartments(
          {
            id: target.id,
            departments: [
              { departmentId: a.id, isPrimary: false },
              { departmentId: b.id, isPrimary: false },
            ],
          },
          superuser(t),
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('15. TWO primaries is a 400', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const a = await createDepartment(fx.prisma, t.org.id);
      const b = await createDepartment(fx.prisma, t.org.id);

      await expectRpc(
        users.setUserDepartments(
          {
            id: target.id,
            departments: [
              { departmentId: a.id, isPrimary: true },
              { departmentId: b.id, isPrimary: true },
            ],
          },
          superuser(t),
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('15b. exactly one primary is accepted', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const a = await createDepartment(fx.prisma, t.org.id);
      const b = await createDepartment(fx.prisma, t.org.id);

      await users.setUserDepartments(
        {
          id: target.id,
          departments: [
            { departmentId: a.id, isPrimary: true },
            { departmentId: b.id, isPrimary: false },
          ],
        },
        superuser(t),
      );

      const rows = await fx.prisma.userDepartment.findMany({
        where: { userId: target.id },
      });
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.isPrimary)).toHaveLength(1);
    });

    it('15c. an EMPTY set is allowed — a user may belong to no department', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const dept = await createDepartment(fx.prisma, t.org.id);

      await users.setUserDepartments(
        {
          id: target.id,
          departments: [{ departmentId: dept.id, isPrimary: true }],
        },
        superuser(t),
      );
      await users.setUserDepartments(
        { id: target.id, departments: [] },
        superuser(t),
      );

      expect(
        await fx.prisma.userDepartment.count({ where: { userId: target.id } }),
      ).toBe(0);
    });

    it('a department from another tenant is rejected', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);
      const target = await addMember(fx.prisma, mine.org.id);

      await expectRpc(
        users.setUserDepartments(
          {
            id: target.id,
            departments: [
              { departmentId: theirs.department.id, isPrimary: true },
            ],
          },
          superuser(mine),
        ),
        status.NOT_FOUND,
      );
    });

    // ------------------------------------------------------------ own profile
  });

  describe('updateOwnProfile', () => {
    it('16. updateOwnProfile writes only the fields it is given', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      const before = await fx.prisma.user.findUniqueOrThrow({
        where: { id: t.user.id },
      });

      // The target is the CALLER, taken from the context — there is no user id
      // in the request, which is what makes this endpoint unable to edit anyone
      // else no matter what a client sends.
      await users.updateOwnProfile(
        { fullName: 'Renamed Person' },
        memberContext(t.user),
      );

      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: t.user.id },
      });
      expect(after.fullName).toBe('Renamed Person');
      // Nothing privileged moved with it.
      expect(after.email).toBe(before.email);
      expect(after.isEmailVerified).toBe(before.isEmailVerified);
      expect(after.isSuperAdmin).toBe(before.isSuperAdmin);
      expect(after.isLocked).toBe(before.isLocked);
    });
  });

  describe('getCurrentUser / getUser', () => {
    it('1. no response ever carries passwordHash or twoFactorSecret', async () => {
      // Asserted on the actual JSON keys, not on a mapper's intent.
      const t = await seedTenantWithUser(fx.prisma, {
        user: { isTwoFactorEnabled: true, twoFactorSecret: 'super-secret' },
      });

      const current = await users.getCurrentUser(t.user.id);
      const single = await users.getUser({ id: t.user.id }, superuser(t));

      for (const payload of [current, single]) {
        const json = JSON.stringify(payload);
        expect(json).not.toMatch(/passwordHash|twoFactorSecret/);
        expect(json).not.toContain('super-secret');
      }
    });

    it('a foreign user is 404 for every by-id operation', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        users.getUser({ id: theirs.user.id }, superuser(mine)),
        status.NOT_FOUND,
      );
      await expectRpc(
        users.updateUser(
          { id: theirs.user.id, fullName: 'X' },
          superuser(mine),
        ),
        status.NOT_FOUND,
      );
      await expectRpc(
        users.deleteUser({ id: theirs.user.id }, superuser(mine)),
        status.NOT_FOUND,
      );
      await expectRpc(
        users.lockUser({ id: theirs.user.id, reason: 'x' }, superuser(mine)),
        status.NOT_FOUND,
      );

      expect(
        (
          await fx.prisma.user.findUniqueOrThrow({
            where: { id: theirs.user.id },
          })
        ).isLocked,
      ).toBe(false);
    });

    it('**a changed or cleared phone number is unverified; the same one stays verified**', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const verify = (phoneNumber: string) =>
        fx.prisma.user.update({
          where: { id: t.user.id },
          data: { phoneNumber, isPhoneVerified: true },
        });
      const update = (phoneNumber: string) =>
        users.updateUser({ id: t.user.id, phoneNumber }, superuser(t));
      const stored = () =>
        fx.prisma.user.findUniqueOrThrow({
          where: { id: t.user.id },
          select: { phoneNumber: true, isPhoneVerified: true },
        });

      await verify('+84901234567');
      await update(' +84901234567 ');
      expect(await stored()).toEqual({
        phoneNumber: '+84901234567',
        isPhoneVerified: true,
      });

      await update('+84907654321');
      expect(await stored()).toEqual({
        phoneNumber: '+84907654321',
        isPhoneVerified: false,
      });

      await verify('+84907654321');
      await update('');
      expect(await stored()).toEqual({
        phoneNumber: null,
        isPhoneVerified: false,
      });
    });
  });

  // ------------------------------------------------- notification audiences

  /**
   * The two AUDIENCE resolvers.
   *
   * **notification-service mocks both, in three suites.** That is correct for
   * those tests, which are about fan-out and quiet hours rather than about
   * roles. The consequence is that the implementations here — including the
   * tenant scoping, which is the security boundary — were reached by nothing.
   * The mocks would have gone on agreeing with each other indefinitely.
   */
  describe('listPermissionHolders', () => {
    it('returns everyone in the tenant holding the permission', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['ticket.read.all'],
      });

      const { items } = await users.listPermissionHolders({
        organizationId: t.org.id,
        permissionCode: 'ticket.read.all',
      });

      expect(items.map((i) => i.userId)).toEqual([t.user.id]);
      expect(items[0]).toMatchObject({ email: t.user.email });
    });

    it('**never crosses a tenant boundary**', async () => {
      // The caller here is a background consumer with no user and no token, so
      // the `organizationId` field is the ONLY thing standing between a quota
      // alert and every address in the database.
      const mine = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['ticket.read.all'],
      });
      const theirs = await seedForeignTenant(fx.prisma, {
        permissionCodes: ['ticket.read.all'],
      });

      const { items } = await users.listPermissionHolders({
        organizationId: mine.org.id,
        permissionCode: 'ticket.read.all',
      });

      expect(items.map((i) => i.userId)).toEqual([mine.user.id]);
      expect(items.map((i) => i.userId)).not.toContain(theirs.user.id);
    });

    it('excludes DELETED and LOCKED accounts', async () => {
      // A notification to a deactivated account is a row nobody will read and
      // mail to an address that may now belong to someone else. A locked user
      // also cannot act on the alert, which is the entire reason for addressing
      // it by permission rather than by name.
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['ticket.read.all'],
      });
      const deleted = await addMember(fx.prisma, t.org.id, {
        roleIds: [t.role.id],
      });
      const locked = await addMember(fx.prisma, t.org.id, {
        roleIds: [t.role.id],
      });

      await fx.prisma.user.update({
        where: { id: deleted.id },
        data: { deletedAt: new Date() },
      });
      await fx.prisma.user.update({
        where: { id: locked.id },
        data: { isLocked: true },
      });

      const { items } = await users.listPermissionHolders({
        organizationId: t.org.id,
        permissionCode: 'ticket.read.all',
      });

      expect(items.map((i) => i.userId)).toEqual([t.user.id]);
    });

    it('holders of a DIFFERENT permission are not an audience', async () => {
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['document.read'],
      });

      const { items } = await users.listPermissionHolders({
        organizationId: t.org.id,
        permissionCode: 'ticket.read.all',
      });

      expect(items).toEqual([]);
    });

    it('**refuses a code that does not exist**, rather than finding nobody', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await expect(
        users.listPermissionHolders({
          organizationId: t.org.id,
          permissionCode: 'organization.updaet',
        }),
      ).rejects.toMatchObject({
        error: { message: "Unknown permission code 'organization.updaet'" },
      });
    });

    it('narrows to a DEPARTMENT when asked, and to the tenant when not', async () => {
      // Absent means the whole tenant, which is right for a quota
      // alert — one budget per organization — and wrong for a ticket
      // escalation: every agent in the company hearing about one department's
      // queue is the noise that makes people stop reading them.
      const t = await seedTenantWithUser(fx.prisma, {
        permissionCodes: ['ticket.read.all'],
      });
      const other = await createDepartment(fx.prisma, t.org.id);
      const elsewhere = await addMember(fx.prisma, t.org.id, {
        roleIds: [t.role.id],
      });
      await fx.prisma.userDepartment.create({
        data: { userId: elsewhere.id, departmentId: other.id },
      });

      const scoped = await users.listPermissionHolders({
        organizationId: t.org.id,
        permissionCode: 'ticket.read.all',
        departmentId: other.id,
      });
      expect(scoped.items.map((i) => i.userId)).toEqual([elsewhere.id]);

      const tenantWide = await users.listPermissionHolders({
        organizationId: t.org.id,
        permissionCode: 'ticket.read.all',
      });
      expect(
        tenantWide.items.map((i) => i.userId).sort(compareAlphabetically),
      ).toEqual([t.user.id, elsewhere.id].sort(compareAlphabetically));
    });

    it('**a missing field is INVALID_ARGUMENT, not a 500**', async () => {
      // The guard added during hardening. Without it an empty string reaches a
      // `@db.Uuid` column, the driver raises, Nest wraps it as UNKNOWN and the
      // gateway answers 500 to something that is plainly a bad request.
      await expectRpc(
        users.listPermissionHolders({
          organizationId: '',
          permissionCode: 'ticket.read.all',
        }),
        status.INVALID_ARGUMENT,
      );

      await expectRpc(
        users.listPermissionHolders({
          organizationId: '00000000-0000-4000-8000-000000000000',
          permissionCode: '',
        }),
        status.INVALID_ARGUMENT,
      );
    });
  });

  describe('listUsersByIds', () => {
    it('turns ids into addresses and quiet-hours settings', async () => {
      // This read decides NOTHING about who should be notified — a ticket event
      // already knows its assignee. Resolving `ticket.read` holders instead
      // would tell every agent in the tenant that one of them got a ticket.
      const t = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: t.user.id },
        data: {
          quietHoursStart: '22:00',
          quietHoursEnd: '07:00',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      });

      const { items } = await users.listUsersByIds({
        organizationId: t.org.id,
        userIds: [t.user.id],
        includeInactive: false,
        projection: UserProjection.USER_PROJECTION_NOTIFICATION,
      });

      expect(items).toEqual([
        {
          userId: t.user.id,
          email: t.user.email,
          fullName: t.user.fullName,
          quietHoursStart: '22:00',
          quietHoursEnd: '07:00',
          timezone: 'Asia/Ho_Chi_Minh',
        },
      ]);
    });

    it('**an id from ANOTHER tenant resolves to nothing**', async () => {
      // Scoped by organization as well as by id. A caller supplying a foreign
      // id gets nothing rather than a lookup that happens to succeed — which
      // matters most here, on a path whose caller is a background consumer with
      // no user to check.
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      const { items } = await users.listUsersByIds({
        organizationId: mine.org.id,
        userIds: [mine.user.id, theirs.user.id],
        includeInactive: false,
        projection: UserProjection.USER_PROJECTION_NOTIFICATION,
      });

      expect(items.map((i) => i.userId)).toEqual([mine.user.id]);
    });

    it('excludes DELETED and LOCKED accounts, like the other audience', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const gone = await addMember(fx.prisma, t.org.id);
      const locked = await addMember(fx.prisma, t.org.id);

      await fx.prisma.user.update({
        where: { id: gone.id },
        data: { deletedAt: new Date() },
      });
      await fx.prisma.user.update({
        where: { id: locked.id },
        data: { isLocked: true },
      });

      const { items } = await users.listUsersByIds({
        organizationId: t.org.id,
        userIds: [t.user.id, gone.id, locked.id],
        includeInactive: false,
        projection: UserProjection.USER_PROJECTION_NOTIFICATION,
      });

      expect(items.map((i) => i.userId)).toEqual([t.user.id]);
    });

    it('unset quiet hours come back ABSENT, never as an empty string', async () => {
      // `optional` on the wire. An empty string would be indistinguishable from
      // a user who set "00:00" — and the quiet-hours window treats those very
      // differently.
      const t = await seedTenantWithUser(fx.prisma);

      const { items } = await users.listUsersByIds({
        organizationId: t.org.id,
        userIds: [t.user.id],
        includeInactive: false,
        projection: UserProjection.USER_PROJECTION_NOTIFICATION,
      });

      expect(items[0].quietHoursStart).toBeUndefined();
      expect(items[0].quietHoursEnd).toBeUndefined();
    });

    it('a missing organizationId is INVALID_ARGUMENT', async () => {
      await expectRpc(
        users.listUsersByIds({
          organizationId: '',
          userIds: [],
          includeInactive: false,
          projection: UserProjection.USER_PROJECTION_NOTIFICATION,
        }),
        status.INVALID_ARGUMENT,
      );
    });
  });

  /**
   * The batch contract
   *
   * Six properties, five of which DataLoader depends on. They are not style:
   * a naive `WHERE id IN (…)` gets two of them wrong, both silently, and one of
   * those serves one tenant's data under another tenant's key.
   */
  describe('ListUsersByIds — the batch contract', () => {
    const ask = (
      organizationId: string,
      userIds: string[],
      overrides: Partial<{
        includeInactive: boolean;
        projection: UserProjection;
      }> = {},
    ) =>
      users.listUsersByIds({
        organizationId,
        userIds,
        includeInactive: false,
        projection: UserProjection.USER_PROJECTION_NOTIFICATION,
        ...overrides,
      });

    it("1. **returns only the CALLER's tenant**", async () => {
      // Property 1, and the one that must never be skipped for a "simple" batch
      // read. The id is a loader's cache key and carries no tenant, so this RPC
      // is the only thing standing between a uuid and another tenant's row.
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedTenantWithUser(fx.prisma);

      const { items } = await ask(mine.org.id, [mine.user.id, theirs.user.id]);

      expect(items.map((item) => item.userId)).toEqual([mine.user.id]);
    });

    it('2. unknown ids are OMITTED, not an error', async () => {
      // Property 2. A batch of 50 where one row was deleted must return 49;
      // erroring fails 50 fields for one absent row, and a deleted assignee is
      // normal rather than exceptional.
      const t = await seedTenantWithUser(fx.prisma);

      const { items } = await ask(t.org.id, [t.user.id, randomUUID()]);

      expect(items.map((item) => item.userId)).toEqual([t.user.id]);
    });

    it('3. duplicate ids collapse', async () => {
      // Property 3. DataLoader dedups its own keys, but a caller may not.
      const t = await seedTenantWithUser(fx.prisma);

      const { items } = await ask(t.org.id, [t.user.id, t.user.id, t.user.id]);

      expect(items).toHaveLength(1);
    });

    it('4. an empty request is an empty response, not an error', async () => {
      // Property 4. A page where nothing has an assignee is a valid page.
      const t = await seedTenantWithUser(fx.prisma);

      const { items, summaries } = await ask(t.org.id, []);

      expect(items).toEqual([]);
      expect(summaries).toEqual([]);
    });

    it('5. **an over-cap batch is INVALID_ARGUMENT, not a truncation**', async () => {
      // Property 5. Without a cap, `first: 100` nested twice is one RPC asking
      // for ten thousand rows. And it must be an ERROR: a truncated batch
      // returns fewer rows than were asked for, which is indistinguishable from
      // those rows having been deleted — so the page renders with silent gaps.
      const t = await seedTenantWithUser(fx.prisma);
      const tooMany = Array.from({ length: BATCH_ID_LIMIT + 1 }, () =>
        randomUUID(),
      );

      await expectRpc(ask(t.org.id, tooMany), status.INVALID_ARGUMENT);
    });

    it('6. `includeInactive: false` still excludes locked users', async () => {
      // The existing notification caller, unchanged: a
      // message to a deactivated account is a row nobody reads.
      const t = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: t.user.id },
        data: { isLocked: true },
      });

      const { items } = await ask(t.org.id, [t.user.id]);

      expect(items).toEqual([]);
    });

    it('7. **`includeInactive: true` returns them, with state attached**', async () => {
      // The loader's question is different: "who IS this?". A ticket assigned
      // to somebody locked this morning must still render their name, and the
      // state rides along so the client can say "Former employee" rather than
      // infer it from an absence it cannot distinguish from a missing row.
      const t = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: t.user.id },
        data: { isLocked: true },
      });

      const { summaries } = await ask(t.org.id, [t.user.id], {
        includeInactive: true,
        projection: UserProjection.USER_PROJECTION_SUMMARY,
      });

      expect(summaries).toHaveLength(1);
      expect(summaries[0].isLocked).toBe(true);
    });

    it('8. **the loader projection carries NO email**', async () => {
      // Enforced at the WIRE rather than in a gateway mapper.
      // `Ticket.assignee` is reachable with ticket access alone, so a caller
      // with no `user.read` must not come away holding an agent's address —
      // and data the gateway never receives is data it cannot leak.
      const t = await seedTenantWithUser(fx.prisma);

      const { items, summaries } = await ask(t.org.id, [t.user.id], {
        projection: UserProjection.USER_PROJECTION_SUMMARY,
      });

      expect(summaries).toHaveLength(1);
      expect(JSON.stringify(summaries)).not.toContain('@');
      // And the notification-shaped field is empty, so nothing arrives by the
      // other door either.
      expect(items).toEqual([]);
    });
  });

  // ----------------------------------------- the super-admin CHECK constraint

  describe('`users_super_admin_iff_no_tenant`', () => {
    /**
     * **Raw inserts, deliberately.** Prisma's types already make the pair hard
     * to get wrong from application code, and that is exactly why the test has
     * to go under them: the question is whether the DATABASE refuses, because
     * the guard has to hold for a psql session, a future migration and any
     * service that reaches this table.
     */
    const insert = (organizationId: string | null, isSuperAdmin: boolean) =>
      fx.prisma.$executeRawUnsafe(
        `INSERT INTO users (email, password_hash, full_name, organization_id, is_super_admin)
         VALUES ($1, 'x', 'Probe', $2::uuid, $3)`,
        `probe-${randomUUID()}@example.test`,
        organizationId,
        isSuperAdmin,
      );

    it('**1. refuses a tenantless user who is NOT a super admin**', async () => {
      // The row the row is about: no tenant and no platform role. Every tenant
      // filter treats it as unreachable rather than as an error, so it is
      // invisible until somebody goes looking for a user who cannot sign in.
      await expect(insert(null, false)).rejects.toThrow(
        /users_super_admin_iff_no_tenant/,
      );
    });

    it('**2. refuses a super admin who DOES have a tenant**', async () => {
      // The other direction, and the more dangerous one: a cross-tenant
      // account nobody granted, sitting inside a tenant that looks ordinary.
      const organization = await createOrganization(fx.prisma);

      await expect(insert(organization.id, true)).rejects.toThrow(
        /users_super_admin_iff_no_tenant/,
      );
    });

    it('3. allows both legal pairs', async () => {
      // The constraint is an `iff`, so it has to admit as well as refuse —
      // otherwise a test suite that only checks rejections passes against
      // `CHECK (false)`.
      const organization = await createOrganization(fx.prisma);

      await expect(insert(organization.id, false)).resolves.toBe(1);
      await expect(insert(null, true)).resolves.toBe(1);
    });

    it('4. survives a re-seed', async () => {
      // Applied from the SEED rather than a one-off command, because
      // `db push --force-reset` neither creates nor preserves a hand-written
      // constraint — a reset would silently drop it and leave a schema that
      // looks correct. Same shape as the lock CHECK's own idempotency test.
      const seeder = fx.moduleRef.get(DatabaseSeeder);
      await seeder.seed();

      const [{ count }] = await fx.prisma.$queryRawUnsafe<[{ count: bigint }]>(
        `SELECT COUNT(*)::bigint AS count FROM pg_constraint
           WHERE conname = 'users_super_admin_iff_no_tenant'`,
      );
      expect(Number(count)).toBe(1);
    });
  });

  describe('the audit row records what changed', () => {
    /** The last event recorded for `action`, which must serialize as sent. */
    const lastAudit = (action: AuditAction) => {
      const event = fx.audit.record.mock.calls
        .map(
          ([, recorded]) =>
            recorded as { action: AuditAction; metadata: unknown },
        )
        .filter((recorded) => recorded.action === action)
        .at(-1);
      expect(() => JSON.stringify(event)).not.toThrow();
      return event?.metadata;
    };

    it("an admin's edit: values for the phone, names only for date of birth and gender", async () => {
      const t = await seedTenantWithUser(fx.prisma);
      await fx.prisma.user.update({
        where: { id: t.user.id },
        data: { phoneNumber: '+84901234567', isPhoneVerified: true },
      });

      await users.updateUser(
        {
          id: t.user.id,
          phoneNumber: '+84907654321',
          dob: '1990-02-03',
          gender: Gender.GENDER_FEMALE,
        },
        superuser(t),
      );

      const metadata = lastAudit(AuditAction.USER_UPDATED);
      expect(metadata).toEqual({
        before: { phoneNumber: '+84901234567', isPhoneVerified: true },
        after: { phoneNumber: '+84907654321', isPhoneVerified: false },
        personalFields: expect.arrayContaining(['dob', 'gender']),
      });
      expect(JSON.stringify(metadata)).not.toMatch(/1990|FEMALE/);
    });

    it('their own edit: the name by value, the gender by name', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const before = await fx.prisma.user.findUniqueOrThrow({
        where: { id: t.user.id },
      });

      await users.updateOwnProfile(
        { fullName: 'Renamed Person', gender: Gender.GENDER_FEMALE },
        memberContext(t.user),
      );

      expect(lastAudit(AuditAction.USER_UPDATED)).toEqual({
        self: true,
        before: { fullName: before.fullName },
        after: { fullName: 'Renamed Person' },
        personalFields: ['gender'],
      });
    });

    it('a change of primary department alone is recorded', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const target = await addMember(fx.prisma, t.org.id);
      const a = await createDepartment(fx.prisma, t.org.id);
      const b = await createDepartment(fx.prisma, t.org.id);
      const set = (primary: string) =>
        users.setUserDepartments(
          {
            id: target.id,
            departments: [a, b].map((department) => ({
              departmentId: department.id,
              isPrimary: department.id === primary,
            })),
          },
          superuser(t),
        );
      await set(a.id);

      await set(b.id);

      const metadata = lastAudit(AuditAction.USER_DEPARTMENTS_UPDATED) as {
        before: { departmentIds: string[]; primaryDepartmentId: string };
        after: { departmentIds: string[]; primaryDepartmentId: string };
      };
      expect(metadata.before.primaryDepartmentId).toBe(a.id);
      expect(metadata.after.primaryDepartmentId).toBe(b.id);
      expect([...metadata.after.departmentIds].sort()).toEqual(
        [a.id, b.id].sort(),
      );
    });
  });
});
