import { RpcException } from '@nestjs/microservices';
import { expectRpc, rpcCode } from '@synapsedesk/testing/rpc';
import { status } from '@grpc/grpc-js';
import {
  RefusalCode,
  PERMISSION_CODES,
  SYSTEM_ROLE_PERMISSIONS,
  SystemRoleName,
} from '@synapsedesk/contracts';
import { compareAlphabetically } from '@synapsedesk/core';
import { SortOrder } from '@synapsedesk/grpc-proto';
import {
  refusalOf,
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
  pageRequest,
  superuser,
} from '../utils';
import {
  addMember,
  createRole,
  findSystemRole,
  seedForeignTenant,
  seedTenantWithUser,
} from '../factories';
import { RolesService } from '../../src/modules/roles/roles.service';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';
import { Logger } from '@nestjs/common';

describe('Roles & Permissions (e2e)', () => {
  let fx: E2eFixture;
  let roles: RolesService;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    roles = fx.moduleRef.get(RolesService);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  // ------------------------------------------------------------------ listing

  describe('listRoles', () => {
    it('1. the list is tenant roles UNION global system roles', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      const list = await roles.listRoles(
        { page: pageRequest(), includeSystem: true },
        superuser(t),
      );

      const names = list.items.map((r) => r.name);
      // The tenant's own role from the fixture, plus all four seeded globals.
      expect(names).toContain(t.role.name);
      expect(names).toEqual(
        expect.arrayContaining([
          SystemRoleName.ORG_ADMIN,
          SystemRoleName.KNOWLEDGE_MANAGER,
          SystemRoleName.SUPPORT_AGENT,
          SystemRoleName.END_USER,
        ]),
      );
      // And nothing belonging to anyone else.
      expect(names).not.toContain(theirs.role.name);
    });

    it('1a. each system role holds exactly its default grants (a Knowledge Manager reads departments, for the analytics filter)', async () => {
      for (const name of Object.values(SystemRoleName)) {
        const role = await fx.prisma.role.findFirstOrThrow({
          where: { organizationId: null, name },
          include: { permissions: { select: { code: true } } },
        });
        expect([
          name,
          role.permissions.map((p) => p.code).sort(compareAlphabetically),
        ]).toEqual([
          name,
          [...SYSTEM_ROLE_PERMISSIONS[name]].sort(compareAlphabetically),
        ]);
      }
      expect(
        SYSTEM_ROLE_PERMISSIONS[SystemRoleName.KNOWLEDGE_MANAGER],
      ).toContain('department.read');
    });

    it("**1c. a system role's holder count is the tenant's own, never the platform's**", async () => {
      // The seeded system roles are shared rows, so their stored counter
      // moves with every tenant's grants. A tenant reading it would learn how
      // many people hold the role across every other tenant.
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedForeignTenant(fx.prisma);
      await addMember(fx.prisma, a.org.id, {
        grantSystemRole: SystemRoleName.SUPPORT_AGENT,
      });
      for (let i = 0; i < 3; i++) {
        await addMember(fx.prisma, b.org.id, {
          grantSystemRole: SystemRoleName.SUPPORT_AGENT,
        });
      }
      const agent = await findSystemRole(
        fx.prisma,
        SystemRoleName.SUPPORT_AGENT,
      );

      const list = await roles.listRoles(
        { page: pageRequest(), includeSystem: true },
        superuser(a),
      );
      expect(
        list.items.find((role) => role.id === agent.id)?.userAssigned,
      ).toBe(1);
      expect(
        (await roles.getRole({ id: agent.id }, superuser(a))).userAssigned,
      ).toBe(1);
      expect(
        (await roles.getRole({ id: agent.id }, superuser(b))).userAssigned,
      ).toBe(3);
    });

    it("**1d. sorting by holders follows the tenant's own count, both directions and across pages**", async () => {
      // The stored counters of the shared system rows are set to an order the
      // tenant's own counts contradict, so ordering by the column shows here.
      const platformWide: Record<SystemRoleName, number> = {
        [SystemRoleName.SUPPORT_AGENT]: 100,
        [SystemRoleName.END_USER]: 75,
        [SystemRoleName.ORG_ADMIN]: 50,
        [SystemRoleName.KNOWLEDGE_MANAGER]: 0,
      };
      for (const [name, count] of Object.entries(platformWide)) {
        await fx.prisma.role.updateMany({
          where: { name, organizationId: null, isSystemRole: true },
          data: { userAssigned: count },
        });
      }
      const a = await seedTenantWithUser(fx.prisma);
      for (const grant of [
        SystemRoleName.KNOWLEDGE_MANAGER,
        SystemRoleName.KNOWLEDGE_MANAGER,
        SystemRoleName.SUPPORT_AGENT,
      ]) {
        await addMember(fx.prisma, a.org.id, { grantSystemRole: grant });
      }
      // A deactivated user still holding a role, which no product path leaves
      // (deleteUser releases roles first): counted alike by the number shown
      // and by the order, so the two can't disagree.
      await addMember(fx.prisma, a.org.id, {
        grantSystemRole: SystemRoleName.END_USER,
        user: { deletedAt: new Date() },
      });

      const sorted = async (
        sortOrder: SortOrder,
        paging: { page: number; limit: number } = { page: 1, limit: 50 },
      ) =>
        (
          await roles.listRoles(
            {
              page: pageRequest({
                sortBy: 'userAssigned',
                sortOrder,
                ...paging,
              }),
              includeSystem: true,
            },
            superuser(a),
          )
        ).items;
      const byCount =
        (sign: number) =>
        (x: { userAssigned: number; id: string }, y: typeof x) =>
          sign * (x.userAssigned - y.userAssigned) ||
          sign * (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

      const desc = await sorted(SortOrder.SORT_ORDER_DESC);
      expect(desc.map((r) => r.userAssigned)).toEqual([2, 1, 1, 1, 0]);
      expect(desc.map((r) => r.id)).toEqual(
        [...desc].sort(byCount(-1)).map((r) => r.id),
      );
      // Knowledge Manager first: the tenant's most-held, the platform's least.
      expect(desc[0].name).toBe(SystemRoleName.KNOWLEDGE_MANAGER);

      const asc = await sorted(SortOrder.SORT_ORDER_ASC);
      expect(asc.map((r) => r.id)).toEqual(
        [...asc].sort(byCount(1)).map((r) => r.id),
      );
      expect(asc.at(-1)?.name).toBe(SystemRoleName.KNOWLEDGE_MANAGER);

      // The sorted path selects exactly what the default path and its total
      // select, with and without a search term.
      for (const searchTerm of ['', 'agent']) {
        const [bySort, byDefault] = await Promise.all(
          ['userAssigned', ''].map((sortBy) =>
            roles.listRoles(
              {
                page: pageRequest({ sortBy, searchTerm }),
                includeSystem: true,
              },
              superuser(a),
            ),
          ),
        );
        expect(bySort.items.map((r) => r.id).sort()).toEqual(
          byDefault.items.map((r) => r.id).sort(),
        );
        expect(bySort.meta?.totalItems).toBe(bySort.items.length);
      }

      // Pages of two, across both tie boundaries, read as the one list.
      const paged: { id: string }[] = [];
      for (const page of [1, 2, 3]) {
        paged.push(
          ...(await sorted(SortOrder.SORT_ORDER_DESC, { page, limit: 2 })),
        );
      }
      expect(paged.map((r) => r.id)).toEqual(desc.map((r) => r.id));
    });

    it("1b. includeSystem=false narrows it to the tenant's own roles", async () => {
      const t = await seedTenantWithUser(fx.prisma);

      const list = await roles.listRoles(
        { page: pageRequest(), includeSystem: false },
        superuser(t),
      );

      expect(list.items.map((r) => r.name)).toEqual([t.role.name]);
    });
  });

  // ----------------------------------------------------------------- creation

  describe('createRole', () => {
    it('3. a tenant-created role is always tenant-scoped and never a system role', async () => {
      // A global role is visible to every customer; minting one from a tenant
      // endpoint would leak a role definition across the whole platform.
      const t = await seedTenantWithUser(fx.prisma);

      const created = await roles.createRole(
        {
          name: 'Tier 2 Lead',
          description: 'Runs the escalation queue',
          permissionCodes: ['ticket.read.all'],
        },
        superuser(t),
      );

      const row = await fx.prisma.role.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(row.organizationId).toBe(t.org.id);
      expect(row.isSystemRole).toBe(false);
    });

    it('4. the same role name in two tenants both succeed', async () => {
      const a = await seedTenantWithUser(fx.prisma);
      const b = await seedForeignTenant(fx.prisma);

      await expect(
        roles.createRole(
          { name: 'Tier 2 Lead', description: '', permissionCodes: [] },
          superuser(a),
        ),
      ).resolves.toMatchObject({ name: 'Tier 2 Lead' });
      await expect(
        roles.createRole(
          { name: 'Tier 2 Lead', description: '', permissionCodes: [] },
          superuser(b),
        ),
      ).resolves.toMatchObject({ name: 'Tier 2 Lead' });
    });

    it('4b. a duplicate name within ONE tenant is a 409', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await roles.createRole(
        { name: 'Tier 2 Lead', description: '', permissionCodes: [] },
        superuser(t),
      );

      await expectRpc(
        roles.createRole(
          { name: 'Tier 2 Lead', description: '', permissionCodes: [] },
          superuser(t),
        ),
        status.ALREADY_EXISTS,
      );
    });

    it('an unknown permission code is rejected, not silently dropped', async () => {
      // Silently dropping it would create a role that looks right in the request
      // and grants less than the admin believes.
      const t = await seedTenantWithUser(fx.prisma);

      await expectRpc(
        roles.createRole(
          {
            name: 'Bogus',
            description: '',
            permissionCodes: ['ticket.read.all', 'not.a.real.code'],
          },
          superuser(t),
        ),
        status.INVALID_ARGUMENT,
      );
    });
  });

  // ---------------------------------------------------------- system roles

  describe('updateRole / deleteRole — system roles', () => {
    it('2. a system role cannot be renamed or deleted, enforced in the SERVICE', async () => {
      // Not merely hidden in the UI: the global roles are shared by every tenant,
      // so one tenant renaming "Org Admin" would rename it for everyone.
      const t = await seedTenantWithUser(fx.prisma);
      const systemRole = await findSystemRole(
        fx.prisma,
        SystemRoleName.ORG_ADMIN,
      );

      await expectRpc(
        roles.updateRole({ id: systemRole.id, name: 'Hijacked' }, superuser(t)),
        status.PERMISSION_DENIED,
      );
      await expectRpc(
        roles.deleteRole({ id: systemRole.id }, superuser(t)),
        status.PERMISSION_DENIED,
      );
      await expectRpc(
        roles.setRolePermissions(
          { id: systemRole.id, permissionCodes: [] },
          superuser(t),
        ),
        status.PERMISSION_DENIED,
      );

      const unchanged = await fx.prisma.role.findUniqueOrThrow({
        where: { id: systemRole.id },
      });
      expect(unchanged.name).toBe(SystemRoleName.ORG_ADMIN);
    });
  });

  // ----------------------------------------------------------------- deletion

  describe('deleteRole', () => {
    it('5. deleting a role with holders is a 409 — no silent cascade', async () => {
      // Roles are HARD-deleted, so `user_roles` cascades away with them. This
      // guard is the only thing between a mis-click and stripping a role from
      // forty people — a permission change nobody authorised and nothing records
      // well enough to undo.
      const t = await seedTenantWithUser(fx.prisma);

      const error = await roles
        .deleteRole({ id: t.role.id }, superuser(t))
        .catch((e: unknown) => e);

      expect(rpcCode(error)).toBe(status.ABORTED);
      expect((error as RpcException).getError()).toMatchObject({
        message: expect.stringContaining('1 user'),
      });
      expect(
        await fx.prisma.role.findUnique({ where: { id: t.role.id } }),
      ).not.toBeNull();
    });

    it('5b. an unheld role deletes cleanly', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const spare = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      await roles.deleteRole({ id: spare.id }, superuser(t));

      expect(
        await fx.prisma.role.findUnique({ where: { id: spare.id } }),
      ).toBeNull();
    });

    it('**an empty description on update clears it**: stored as null, read back as none', async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const role = await roles.createRole(
        {
          name: 'Tier 2 Lead',
          description: 'Escalations',
          permissionCodes: [],
        },
        superuser(mine),
      );

      await roles.updateRole({ id: role.id, description: '' }, superuser(mine));

      const row = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });
      expect(row.description).toBeNull();
      expect(
        (await roles.getRole({ id: role.id }, superuser(mine))).description,
      ).toBeUndefined();
    });

    it("another tenant's role is 404 for every operation", async () => {
      const mine = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        roles.getRole({ id: theirs.role.id }, superuser(mine)),
        status.NOT_FOUND,
      );
      await expectRpc(
        roles.updateRole(
          { id: theirs.role.id, name: 'Taken' },
          superuser(mine),
        ),
        status.NOT_FOUND,
      );
      await expectRpc(
        roles.deleteRole({ id: theirs.role.id }, superuser(mine)),
        status.NOT_FOUND,
      );
    });
  });

  // ------------------------------------------------------------- permissions

  describe('setRolePermissions', () => {
    it('setRolePermissions REPLACES rather than adds', async () => {
      // `set`, not `connect`: sending the same body twice must be a no-op, and a
      // code left out must genuinely be revoked.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
        permissionCodes: ['ticket.read.all', 'document.read'],
      });

      const updated = await roles.setRolePermissions(
        { id: role.id, permissionCodes: ['document.read'] },
        superuser(t),
      );

      expect(updated.permissionCodes).toEqual(['document.read']);
    });

    it('**a save carrying a retired code is refused, and the role keeps what it had**', async () => {
      // ADR 0038: a role may still hold a retired code, but it can't be granted
      // again; the editor asks the person to untick it before saving.
      const retired = await fx.prisma.permission.create({
        data: { code: 'ticket.teleport', name: 'Teleport' },
      });
      try {
        const t = await seedTenantWithUser(fx.prisma);
        const role = await createRole(fx.prisma, {
          organizationId: t.org.id,
          createdById: t.user.id,
          permissionCodes: ['document.read', 'ticket.teleport'],
        });

        await expectRpc(
          roles.setRolePermissions(
            {
              id: role.id,
              permissionCodes: [
                'document.read',
                'ticket.read.all',
                'ticket.teleport',
              ],
            },
            superuser(t),
          ),
          status.INVALID_ARGUMENT,
        );

        const after = await roles.getRole({ id: role.id }, superuser(t));
        expect([...after.permissionCodes].sort()).toEqual(
          ['document.read', 'ticket.teleport'].sort(),
        );
      } finally {
        await fx.prisma.permission.delete({ where: { id: retired.id } });
      }
    });

    it('6. setRolePermissions applies the SAME no-escalation rule', async () => {
      // Second enforcement point for the same rule, and an independent code path
      // — without this an actor could create a harmless role and then widen it.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      const limitedActor = memberContext(t.user, ['role.update', 'role.read']);

      await expectRpc(
        roles.setRolePermissions(
          { id: role.id, permissionCodes: ['organization.update'] },
          limitedActor,
        ),
        status.PERMISSION_DENIED,
      );

      const unchanged = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
        include: { permissions: true },
      });
      expect(unchanged.permissions).toHaveLength(0);
    });

    it('6b. createRole applies it too', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const limitedActor = memberContext(t.user, ['role.create']);

      await expectRpc(
        roles.createRole(
          {
            name: 'Escalation',
            description: '',
            permissionCodes: ['organization.update'],
          },
          limitedActor,
        ),
        status.PERMISSION_DENIED,
      );
    });

    it('6c. granting exactly what the actor holds is allowed', async () => {
      // The rule is "no MORE than you hold", not "nothing at all" — otherwise
      // delegation is impossible and the permission is useless.
      const t = await seedTenantWithUser(fx.prisma);
      const actor = memberContext(t.user, ['role.create', 'document.read']);

      await expect(
        roles.createRole(
          {
            name: 'Reader',
            description: '',
            permissionCodes: ['document.read'],
          },
          actor,
        ),
      ).resolves.toMatchObject({ permissionCodes: ['document.read'] });
    });
  });

  describe('listPermissions', () => {
    /**
     * A row in the table that is not in `PERMISSION_CODES`.
     *
     * Manufactured because nothing to fixture against exists: the table mirrors
     * the array exactly, so no retired row is reachable until a code is
     * removed. Removed again after each test — `reset()` preserves seeded
     * reference data, so this row would otherwise leak into every later
     * assertion about the catalog.
     */
    const manufactured: string[] = [];
    const retire = async (code: string, name: string) => {
      const row = await fx.prisma.permission.create({ data: { code, name } });
      manufactured.push(row.id);

      return row;
    };

    afterEach(async () => {
      if (manufactured.length === 0) return;

      await fx.prisma.permission.deleteMany({
        where: { id: { in: manufactured.splice(0) } },
      });
    });

    it('7. every permission carries a group derived from its code prefix', async () => {
      // Derived, not stored — which is what lets the role editor render sections
      // without a column that could disagree with the code it is grouping.
      const result = await roles.listPermissions();

      expect(
        result.items.map((p) => p.code).sort(compareAlphabetically),
      ).toEqual([...PERMISSION_CODES].sort(compareAlphabetically));

      for (const permission of result.items) {
        expect(permission.code.startsWith(`${permission.group}.`)).toBe(true);
      }

      // And the grouping is genuinely coarser than the codes: `ticket.read.all`
      // and `ticket.create` land together.
      const groups = new Set(result.items.map((p) => p.group));
      expect(groups.size).toBeLessThan(result.items.length);
      expect(groups).toContain('ticket');
    });

    it('**7c. a code in the TABLE and not in the array comes back retired**', async () => {
      // Manufactured, because there is nothing to fixture against: the table
      // mirrors PERMISSION_CODES exactly today, so no retired row exists until
      // the first removal. That is what makes this latent rather than broken —
      // and the seeder's retirement path is the deliberate one, so the first
      // removal is when it starts mattering.
      const retired = await retire('ticket.teleport', 'Teleport Tickets');

      const result = await roles.listPermissions();

      const row = result.items.find((item) => item.id === retired.id);
      expect(row?.isRetired).toBe(true);
    });

    it('**7d. every SEEDED code comes back NOT retired**', async () => {
      // Not padding: `!includes` inverted passes 7c on a fixture that contains
      // only the manufactured row, and would mark the entire catalog dead —
      // an editor with no grantable permission in it.
      await retire('ticket.levitate', 'Levitate Tickets');

      const result = await roles.listPermissions();

      const live = result.items.filter((item) => !item.isRetired);
      expect(live.map((item) => item.code).sort(compareAlphabetically)).toEqual(
        [...PERMISSION_CODES].sort(compareAlphabetically),
      );
    });

    it('7e. granting a retired code is refused, as the catalog now advertises', async () => {
      // Existing behavior, pinned now that the catalog distinguishes them:
      // the editor can stop offering it, and the API refuses it either way.
      const t = await seedTenantWithUser(fx.prisma);
      await retire('ticket.vanish', 'Vanish Tickets');
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      await expectRpc(
        roles.setRolePermissions(
          { id: role.id, permissionCodes: ['ticket.vanish'] as never },
          superuser(t),
        ),
        status.INVALID_ARGUMENT,
      );
    });

    it('7b. there is no tenant-facing way to mint a permission', async () => {
      // PERMISSION_CODES in packages/contracts is the source of truth and the table is
      // seeded from it. A code created through an API is one no
      // `@RequirePermission` can reference and no `PermissionCode` type knows
      // about.
      expect(await fx.prisma.permission.count()).toBe(PERMISSION_CODES.length);
      expect('createPermission' in roles).toBe(false);
    });
  });

  // ---------------------------------------------------- user role assignment

  describe('assignRoleUsers / revokeRoleUser', () => {
    it('**1. assigning a role a user ALREADY holds does not move the counter**', async () => {
      // `connect` is idempotent and `increment` is not, so counting the request
      // rather than the delta is how `user_assigned` drifts high — and a high
      // counter blocks `DELETE /roles/:id` forever, with no UI that can explain
      // why.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);

      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );
      const once = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });

      // Again, same user.
      const twice = await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );

      expect(once.userAssigned).toBe(1);
      expect(twice.userAssigned).toBe(1);
    });

    it('**2. three users where one already holds it increments by exactly two**', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const [a, b, c] = await Promise.all([
        addMember(fx.prisma, t.org.id),
        addMember(fx.prisma, t.org.id),
        addMember(fx.prisma, t.org.id),
      ]);
      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [a.id] },
        superuser(t),
      );

      const after = await roles.assignRoleUsers(
        { roleId: role.id, userIds: [a.id, b.id, c.id] },
        superuser(t),
      );

      expect(after.userAssigned).toBe(3);
    });

    it('**3. a batch containing another tenant’s user fails WHOLE**', async () => {
      // The check reuse does not supply: `setUserRoles` takes a userId and
      // never validates it. A partial bulk cannot be diagnosed without
      // re-reading, and the obvious retry re-applies the half that worked.
      const t = await seedTenantWithUser(fx.prisma);
      const stranger = await seedForeignTenant(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const mine = await addMember(fx.prisma, t.org.id);

      await expectRpc(
        roles.assignRoleUsers(
          { roleId: role.id, userIds: [mine.id, stranger.user.id] },
          superuser(t),
        ),
        status.NOT_FOUND,
      );

      // Nothing written — not even the half that was legitimate.
      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });
      expect(after.userAssigned).toBe(0);
    });

    it('4. revoking decrements, and the role comes back with the new count', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);
      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );

      const after = await roles.revokeRoleUser(
        { roleId: role.id, userId: member.id },
        superuser(t),
      );

      expect(after.userAssigned).toBe(0);
    });

    it('**5. revoking a role the user does not hold is NOT_FOUND**', async () => {
      // "It was already gone" and "I removed it" must not look the same to an
      // audit reader.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);

      await expectRpc(
        roles.revokeRoleUser(
          { roleId: role.id, userId: member.id },
          superuser(t),
        ),
        status.NOT_FOUND,
      );
    });

    it('**6. revoking ORG_ADMIN from the last admin is refused**', async () => {
      // The route that NAMES the operation. It inherits the guard because the
      // write goes through `setUserRoles`, which is where the guard lives —
      // walking around that primitive would have left this path unguarded.
      const t = await seedTenantWithUser(fx.prisma);
      const onlyAdmin = await addMember(fx.prisma, t.org.id, {
        grantSystemRole: SystemRoleName.ORG_ADMIN,
      });
      const orgAdmin = await findSystemRole(
        fx.prisma,
        SystemRoleName.ORG_ADMIN,
      );

      await expectRpc(
        roles.revokeRoleUser(
          { roleId: orgAdmin.id, userId: onlyAdmin.id },
          superuser(t),
        ),
        status.ABORTED,
      );

      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: onlyAdmin.id },
        include: { roles: { select: { name: true } } },
      });
      expect(after.roles.map((role) => role.name)).toContain(
        String(SystemRoleName.ORG_ADMIN),
      );
    });

    it('**7. a bulk assign writes one audit row PER USER, with before/after**', async () => {
      // A row whose resource is the ROLE and whose metadata is twenty user ids
      // cannot answer "when did this user get this role".
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const [a, b] = await Promise.all([
        addMember(fx.prisma, t.org.id),
        addMember(fx.prisma, t.org.id),
      ]);
      fx.audit.record.mockClear();

      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [a.id, b.id] },
        superuser(t),
      );

      const events = fx.audit.record.mock.calls.map(
        ([, event]: [unknown, { action: string; resourceId: string }]) => event,
      );
      expect(events).toHaveLength(2);
      expect(
        events.map((event) => event.resourceId).sort(compareAlphabetically),
      ).toEqual([a.id, b.id].sort(compareAlphabetically));
      expect(events[0].action).toBe('USER_ROLES_UPDATED');
    });

    it('**7b. `before` is the set the transaction actually replaced**', async () => {
      // The testable half of "read inside the transaction". The concurrent
      // interleave itself is NOT deterministically testable here — there is no
      // seam to suspend between the read and the write inside
      // `assignRoleUsers`, and a timing race would be flaky and deleted. What a
      // regression DOES show up as is a `before` that disagrees with the row
      // state the write replaced.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const other = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);
      // Give them a role first, so `before` is non-empty and an omission shows.
      await roles.assignRoleUsers(
        { roleId: other.id, userIds: [member.id] },
        superuser(t),
      );
      fx.audit.record.mockClear();

      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );

      const [[, event]] = fx.audit.record.mock.calls as [
        [unknown, { metadata: { before: string[]; after: string[] } }],
      ];
      expect(event.metadata.before).toEqual([other.id]);
      expect([...event.metadata.after].sort(compareAlphabetically)).toEqual(
        [other.id, role.id].sort(compareAlphabetically),
      );

      // And the row agrees: the pre-existing role SURVIVED the replacement.
      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: member.id },
        include: { roles: { select: { id: true } } },
      });
      expect(
        after.roles.map((held) => held.id).sort(compareAlphabetically),
      ).toEqual([other.id, role.id].sort(compareAlphabetically));
    });

    it('**7c. revoking leaves the user’s OTHER roles alone**', async () => {
      // Subtractive, not replace: the caller named one role and said nothing
      // about the rest.
      const t = await seedTenantWithUser(fx.prisma);
      const going = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const staying = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);
      await roles.assignRoleUsers(
        { roleId: going.id, userIds: [member.id] },
        superuser(t),
      );
      await roles.assignRoleUsers(
        { roleId: staying.id, userIds: [member.id] },
        superuser(t),
      );

      await roles.revokeRoleUser(
        { roleId: going.id, userId: member.id },
        superuser(t),
      );

      const after = await fx.prisma.user.findUniqueOrThrow({
        where: { id: member.id },
        include: { roles: { select: { id: true } } },
      });
      expect(after.roles.map((held) => held.id)).toEqual([staying.id]);
      // And only the revoked role's counter moved.
      const stayingRow = await fx.prisma.role.findUniqueOrThrow({
        where: { id: staying.id },
      });
      expect(stayingRow.userAssigned).toBe(1);
    });

    it('**7d. no-escalation applies, and the refusal NAMES the user**', async () => {
      // `assertGrantable` runs over each user's WHOLE resulting set, not the
      // delta — so one existing holder of a wider role can refuse a batch about
      // users the caller was not trying to change. The primitive's message
      // lists permission codes only, which reads as a bug unless it says WHO.
      const t = await seedTenantWithUser(fx.prisma);
      const wide = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
        permissionCodes: ['organization.update'],
      });
      const member = await addMember(fx.prisma, t.org.id);
      const limitedActor = memberContext(t.user, ['user.role.assign']);

      const refusal = roles.assignRoleUsers(
        { roleId: wide.id, userIds: [member.id] },
        limitedActor,
      );

      expect(await refusalOf(refusal)).toEqual({
        code: status.PERMISSION_DENIED,
        message: expect.stringContaining(member.id) as string,
        details: {
          code: RefusalCode.PERMISSION_NOT_HELD,
          permissions: ['organization.update'],
        },
      });

      // And nothing was written — the batch rolls back whole.
      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: wide.id },
      });
      expect(after.userAssigned).toBe(0);
    });

    it('8. a user who already held the role gets NO audit row', async () => {
      // Nothing changed, so there is nothing to record — a row saying "before
      // and after are identical" is noise in a trail read for changes.
      const t = await seedTenantWithUser(fx.prisma);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });
      const member = await addMember(fx.prisma, t.org.id);
      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );
      fx.audit.record.mockClear();

      await roles.assignRoleUsers(
        { roleId: role.id, userIds: [member.id] },
        superuser(t),
      );

      expect(fx.audit.record).not.toHaveBeenCalled();
    });
  });

  describe('grantRoles / releaseUserRoles', () => {
    it('grantRoles bumps the counter for a user and role of the named tenant', async () => {
      // The paths that cannot supply an actor to check against (invitation
      // acceptance, a new organization's first admin). Every administrative
      // path uses `setUserRoles` instead.
      const t = await seedTenantWithUser(fx.prisma);
      const joiner = await addMember(fx.prisma, t.org.id);
      const role = await createRole(fx.prisma, {
        organizationId: t.org.id,
        createdById: t.user.id,
      });

      await fx.prisma.$transaction((tx) =>
        roles.grantRoles(tx, joiner.id, [role.id], t.org.id),
      );

      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: role.id },
      });
      expect(after.userAssigned).toBe(1);
    });

    it('**grantRoles refuses another tenant’s user, or another tenant’s role**, and grants nothing', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        fx.prisma.$transaction((tx) =>
          roles.grantRoles(tx, theirs.user.id, [t.role.id], t.org.id),
        ),
        status.NOT_FOUND,
      );
      await expectRpc(
        fx.prisma.$transaction((tx) =>
          roles.grantRoles(tx, t.user.id, [theirs.role.id], t.org.id),
        ),
        status.NOT_FOUND,
      );
      await expect(
        fx.prisma.role.findUniqueOrThrow({ where: { id: theirs.role.id } }),
      ).resolves.toMatchObject({ userAssigned: theirs.role.userAssigned });
    });

    it('**setUserRoles refuses a user of another tenant**, whatever roles it names', async () => {
      const t = await seedTenantWithUser(fx.prisma);
      const theirs = await seedForeignTenant(fx.prisma);

      await expectRpc(
        fx.prisma.$transaction((tx) =>
          roles.setUserRoles(tx, theirs.user.id, [t.role.id], superuser(t)),
        ),
        status.NOT_FOUND,
      );
    });

    it('releaseUserRoles decrements every role a departing user held', async () => {
      const t = await seedTenantWithUser(fx.prisma);

      await fx.prisma.$transaction((tx) =>
        roles.releaseUserRoles(tx, t.user.id),
      );

      const after = await fx.prisma.role.findUniqueOrThrow({
        where: { id: t.role.id },
      });
      expect(after.userAssigned).toBe(0);
      expect(
        await fx.prisma.user.findUniqueOrThrow({
          where: { id: t.user.id },
          include: { roles: true },
        }),
      ).toMatchObject({ roles: [] });
    });
  });

  // ------------------------------------------- retired codes, and who holds them

  /**
   * known-gaps #10, and the reason it is latent.
   *
   * A code removed from `PERMISSION_CODES` is deliberately left in the
   * `permissions` table: tenant custom roles may still reference it, and
   * deleting the row would cascade that grant away silently (ADR 0038). The
   * codes alone say what is dead; the report names who still grants it, which
   * is the only form an operator can act on.
   *
   * **`PERMISSION_CODES` and the table match exactly today**, so the report
   * is empty on every real boot and this is the only way to see it work — the
   * retired row has to be manufactured.
   */
  describe('the boot report names the roles holding a RETIRED code', () => {
    /**
     * A role granting the retired code, built in two steps.
     *
     * `createRole`'s `permissionCodes` is typed `PermissionCode[]`, and a
     * retired code is by definition not one — the union is the compile-time
     * artifact ADR 0038 makes it. So the role is created live and the dead
     * grant is connected afterwards, which is also how a real one got there:
     * it was legal when it was granted.
     */
    const grantRetired = async (
      tenant: Awaited<ReturnType<typeof seedTenantWithUser>>,
      name: string,
    ) => {
      const role = await createRole(fx.prisma, {
        organizationId: tenant.org.id,
        createdById: tenant.user.id,
        overrides: { name },
      });

      return fx.prisma.role.update({
        where: { id: role.id },
        data: { permissions: { connect: { code: RETIRED } } },
      });
    };

    /**
     * The manufactured retired row, and why it has to be cleaned up by hand.
     *
     * `fx.reset()` truncates tenant data and deliberately LEAVES the seeded
     * permission catalog — the bootstrap spec asserts exactly that. So a row
     * added here survives into every later test in the run: measured, it broke
     * the second test in this describe on a unique-name collision and the
     * bootstrap spec's catalog assertion at the same time.
     */
    const RETIRED = 'retired.test';

    afterEach(async () => {
      await fx.prisma.permission.deleteMany({ where: { code: RETIRED } });
    });

    const seedRetiredCode = () =>
      fx.prisma.permission.create({
        data: { code: RETIRED, name: 'Retired (test)' },
      });

    const retiredWarnings = async (): Promise<string[]> => {
      const lines: string[] = [];
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation((message: unknown) => {
          lines.push(String(message));
        });

      try {
        await fx.moduleRef.get(DatabaseSeeder).seed();
      } finally {
        warn.mockRestore();
      }

      return lines;
    };

    it('**1. names the role, its tenant and the dead code it still grants**', async () => {
      const tenant = await seedTenantWithUser(fx.prisma);

      // A code the array no longer has. `skipDuplicates` on the seeder's
      // createMany leaves it alone; `notIn PERMISSION_CODES` is what finds it.
      await seedRetiredCode();

      const holder = await grantRetired(tenant, 'Legacy Auditor');

      const lines = await retiredWarnings();

      expect(lines.some((line) => line.includes(RETIRED))).toBe(true);

      const named = lines.find((line) => line.includes(holder.id));
      expect(named).toBeDefined();
      expect(named).toContain('Legacy Auditor');
      expect(named).toContain(tenant.org.id);
      expect(named).toContain(RETIRED);
    });

    it('2. leaves a role holding only LIVE codes out of the report', async () => {
      // The half that makes the first assertion mean something: a report that
      // named every role would be as useless as one that named none.
      const tenant = await seedTenantWithUser(fx.prisma);

      await seedRetiredCode();

      const holder = await grantRetired(tenant, 'Legacy Auditor');
      const healthy = await createRole(fx.prisma, {
        organizationId: tenant.org.id,
        createdById: tenant.user.id,
        permissionCodes: ['user.read'],
        overrides: { name: 'Ordinary Agent' },
      });

      const lines = await retiredWarnings();

      expect(lines.some((line) => line.includes(holder.id))).toBe(true);
      expect(lines.some((line) => line.includes(healthy.id))).toBe(false);
      expect(lines.some((line) => line.includes('Ordinary Agent'))).toBe(false);
    });

    it('3. says nothing at all when every code is live', async () => {
      // The ordinary boot, which is every boot today. A report that fired on a
      // healthy catalog would train an operator to ignore it.
      await seedTenantWithUser(fx.prisma);

      const lines = await retiredWarnings();

      expect(lines.some((line) => line.includes('still grants'))).toBe(false);
      expect(lines.some((line) => line.includes('no longer in'))).toBe(false);
    });
  });
});
