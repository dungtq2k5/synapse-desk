import { status } from '@grpc/grpc-js';
import { expectRpc } from '@synapsedesk/testing/rpc';
import { E2eFixture, bootstrapE2eTest } from '../utils/bootstrap';
import { superuser } from '../utils/actors';
import {
  createRole,
  seedForeignTenant,
  seedTenantWithUser,
} from '../factories';
import { PrismaService } from '../../src/modules/prisma/prisma.service';

/**
 * A nested write through the real tenant-scoped client can't reach another
 * tenant's rows: the extension sees only the top-level query, so the nested
 * walk in nest-common's tenant client is what holds these.
 */
describe('nested writes through the tenant-scoped client (e2e)', () => {
  let fx: E2eFixture;
  let prisma: PrismaService;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    prisma = fx.moduleRef.get(PrismaService);
  });
  beforeEach(() => fx.reset());
  afterAll(() => fx.close());

  it('**refuses a nested create that names another tenant**, and writes nothing', async () => {
    const mine = await seedTenantWithUser(fx.prisma);
    const theirs = await seedForeignTenant(fx.prisma);
    const before = await fx.prisma.user.count();

    await expectRpc(
      prisma.scoped(superuser(mine)).department.update({
        where: { id: mine.department.id },
        data: {
          userDepartments: {
            create: {
              isPrimary: false,
              user: {
                create: {
                  email: 'planted@evil.example.test',
                  fullName: 'Planted',
                  organizationId: theirs.org.id,
                },
              },
            },
          },
        },
      }),
      status.INTERNAL,
    );

    expect(await fx.prisma.user.count()).toBe(before);
  });

  it('**a nested connect to another tenant’s row is not found**, and links nothing', async () => {
    const mine = await seedTenantWithUser(fx.prisma);
    const theirs = await seedForeignTenant(fx.prisma);
    const foreignRole = await createRole(fx.prisma, {
      organizationId: theirs.org.id,
      createdById: theirs.user.id,
    });

    await expect(
      prisma.scoped(superuser(mine)).user.update({
        where: { id: mine.user.id },
        data: { roles: { connect: [{ id: foreignRole.id }] } },
      }),
    ).rejects.toMatchObject({ code: 'P2025' });

    const held = await fx.prisma.user.findUniqueOrThrow({
      where: { id: mine.user.id },
      select: { roles: { select: { id: true } } },
    });
    expect(held.roles.map((role) => role.id)).not.toContain(foreignRole.id);
  });

  it('a nested connect to the tenant’s own row, or a shared system role, still links', async () => {
    const mine = await seedTenantWithUser(fx.prisma);
    const own = await createRole(fx.prisma, {
      organizationId: mine.org.id,
      createdById: mine.user.id,
    });
    const system = await fx.prisma.role.findFirstOrThrow({
      where: { organizationId: null, isSystemRole: true },
    });

    await prisma.scoped(superuser(mine)).user.update({
      where: { id: mine.user.id },
      data: { roles: { connect: [{ id: own.id }, { id: system.id }] } },
    });

    const held = await fx.prisma.user.findUniqueOrThrow({
      where: { id: mine.user.id },
      select: { roles: { select: { id: true } } },
    });
    expect(held.roles.map((role) => role.id)).toEqual(
      expect.arrayContaining([own.id, system.id]),
    );
  });
});
