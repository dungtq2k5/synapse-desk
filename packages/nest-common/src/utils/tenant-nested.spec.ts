import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  scopedNested,
  type TenantRelations,
  type TenantRules,
  type TenantScope,
} from './tenant-client';

const ORG = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';

const rules: TenantRules = {
  Organization: { kind: 'self' },
  Department: { kind: 'tenant' },
  User: { kind: 'tenant' },
  Role: { kind: 'tenantOrGlobal' },
  Ticket: { kind: 'tenant' },
  TicketMessage: {
    kind: 'through',
    where: (organizationId) => ({ ticket: { organizationId } }),
  },
  Permission: { kind: 'none' },
};
const relations: TenantRelations = {
  Organization: { users: { model: 'User', list: true } },
  Department: {
    users: { model: 'User', list: true },
    organization: { model: 'Organization', list: false },
  },
  User: {
    organization: { model: 'Organization', list: false },
    department: { model: 'Department', list: false },
    roles: { model: 'Role', list: true },
  },
  Role: { permissions: { model: 'Permission', list: true } },
  Ticket: { messages: { model: 'TicketMessage', list: true } },
  TicketMessage: { ticket: { model: 'Ticket', list: false } },
  Permission: {},
};
const scope: TenantScope = {
  rules,
  relations,
  ambiguous: { Department: ['data'] },
  organizationId: ORG,
};

const TENANT = { organizationId: ORG };
const TENANT_OR_GLOBAL = {
  OR: [{ organizationId: ORG }, { organizationId: null }],
};

/** The refusal, as `[code, message]`. */
function refusal(run: () => unknown): [number, string] | 'returned' {
  try {
    run();
    return 'returned';
  } catch (error) {
    const { code, message } = (error as RpcException).getError() as {
      code: number;
      message: string;
    };
    return [code, message];
  }
}

describe('scopedNested — nested creates', () => {
  it('**stamps a nested create with the tenant, and scopes what it nests in turn**', () => {
    expect(
      scopedNested(
        'Department',
        'create',
        {
          data: {
            name: 'Support',
            users: {
              create: [
                { email: 'a@x.test', roles: { connect: [{ id: 'r1' }] } },
              ],
            },
          },
        },
        scope,
      ),
    ).toEqual({
      data: {
        name: 'Support',
        users: {
          create: [
            {
              email: 'a@x.test',
              organizationId: ORG,
              roles: { connect: [{ id: 'r1', AND: [TENANT_OR_GLOBAL] }] },
            },
          ],
        },
      },
    });
  });

  it('**refuses a nested create that names another tenant**, naming the model', () => {
    expect(
      refusal(() =>
        scopedNested(
          'Department',
          'update',
          {
            where: { id: 'd1' },
            data: {
              users: { create: { email: 'a@x.test', organizationId: OTHER } },
            },
          },
          scope,
        ),
      ),
    ).toEqual([
      status.INTERNAL,
      `A User create names tenant "${OTHER}" from a client scoped to ${ORG}`,
    ]);
  });

  it('stamps every row of a nested createMany, and refuses one naming another tenant', () => {
    expect(
      scopedNested(
        'Department',
        'update',
        {
          where: { id: 'd1' },
          data: {
            users: { createMany: { data: [{ email: 'a' }, { email: 'b' }] } },
          },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'd1' },
      data: {
        users: {
          createMany: {
            data: [
              { email: 'a', organizationId: ORG },
              { email: 'b', organizationId: ORG },
            ],
          },
        },
      },
    });
    expect(
      refusal(() =>
        scopedNested(
          'Department',
          'update',
          {
            where: { id: 'd1' },
            data: {
              users: {
                createMany: { data: [{ email: 'a', organizationId: OTHER }] },
              },
            },
          },
          scope,
        ),
      ),
    ).not.toBe('returned');
  });

  it('**filters connectOrCreate’s where and stamps its create**', () => {
    expect(
      scopedNested(
        'Department',
        'update',
        {
          where: { id: 'd1' },
          data: {
            users: {
              connectOrCreate: { where: { id: 'u1' }, create: { email: 'a' } },
            },
          },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'd1' },
      data: {
        users: {
          connectOrCreate: {
            where: { id: 'u1', AND: [TENANT] },
            create: { email: 'a', organizationId: ORG },
          },
        },
      },
    });
  });

  it('leaves a row that names its tenant through the relation to that relation’s filter', () => {
    expect(
      scopedNested(
        'Department',
        'update',
        {
          where: { id: 'd1' },
          data: {
            users: {
              create: { email: 'a', organization: { connect: { id: OTHER } } },
            },
          },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'd1' },
      data: {
        users: {
          create: {
            email: 'a',
            organization: { connect: { id: OTHER, AND: [{ id: ORG }] } },
          },
        },
      },
    });
  });

  it('**refuses a nested create of the tenant itself**', () => {
    expect(
      refusal(() =>
        scopedNested(
          'User',
          'update',
          {
            where: { id: 'u1' },
            data: { organization: { create: { name: 'x' } } },
          },
          scope,
        ),
      ),
    ).toEqual([
      status.INTERNAL,
      "A tenant-scoped client can't create a Organization: use the platform's unscoped client",
    ]);
  });

  it('does not stamp a child scoped through its parent, and scopes what it nests', () => {
    expect(
      scopedNested(
        'Ticket',
        'update',
        {
          where: { id: 't1' },
          data: {
            messages: {
              create: { body: 'hi', ticket: { connect: { id: 't2' } } },
            },
          },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 't1' },
      data: {
        messages: {
          create: {
            body: 'hi',
            ticket: { connect: { id: 't2', AND: [TENANT] } },
          },
        },
      },
    });
  });
});

describe('scopedNested — nested links and changes', () => {
  const update = (data: object) =>
    scopedNested('User', 'update', { where: { id: 'u1' }, data }, scope) as {
      data: Record<string, unknown>;
    };

  it.each(['connect', 'set', 'disconnect', 'delete', 'deleteMany'])(
    '**%s on a list relation gets the target’s tenant filter**, each item',
    (operation) => {
      expect(
        update({ roles: { [operation]: [{ id: 'r1' }, { id: 'r2' }] } }).data,
      ).toEqual({
        roles: {
          [operation]: [
            { id: 'r1', AND: [TENANT_OR_GLOBAL] },
            { id: 'r2', AND: [TENANT_OR_GLOBAL] },
          ],
        },
      });
    },
  );

  it('connect on a to-one relation gets the filter; disconnect: true passes as written', () => {
    expect(update({ department: { connect: { id: 'd1' } } }).data).toEqual({
      department: { connect: { id: 'd1', AND: [TENANT] } },
    });
    expect(update({ department: { disconnect: true } }).data).toEqual({
      department: { disconnect: true },
    });
  });

  it('**a list relation’s update filters its where and walks its data**', () => {
    expect(
      update({
        roles: {
          update: {
            where: { id: 'r1' },
            data: { name: 'x', permissions: { set: [{ id: 'p1' }] } },
          },
        },
      }).data,
    ).toEqual({
      roles: {
        update: {
          where: { id: 'r1', AND: [TENANT_OR_GLOBAL] },
          data: { name: 'x', permissions: { set: [{ id: 'p1' }] } },
        },
      },
    });
  });

  it('a to-one update written as bare data is wrapped with the filter', () => {
    expect(
      scopedNested(
        'TicketMessage',
        'update',
        { where: { id: 'm1' }, data: { ticket: { update: { title: 'x' } } } },
        scope,
      ),
    ).toEqual({
      where: { id: 'm1' },
      data: {
        ticket: { update: { where: { AND: [TENANT] }, data: { title: 'x' } } },
      },
    });
  });

  it('**refuses a to-one update into a model with a `data` column**, which reads both ways', () => {
    expect(
      refusal(() => update({ department: { update: { data: { a: 1 } } } })),
    ).toEqual([
      status.INTERNAL,
      "The tenant-scoped client can't tell the nested update on Department apart from its data column: update Department at the top level",
    ]);
  });

  it('updateMany filters its where and leaves its data', () => {
    expect(
      update({
        roles: { updateMany: { where: { name: 'a' }, data: { name: 'b' } } },
      }).data,
    ).toEqual({
      roles: {
        updateMany: {
          where: { name: 'a', AND: [TENANT_OR_GLOBAL] },
          data: { name: 'b' },
        },
      },
    });
  });

  it('**a nested upsert filters its where, stamps its create and walks its update**', () => {
    expect(
      scopedNested(
        'Department',
        'update',
        {
          where: { id: 'd1' },
          data: {
            users: {
              upsert: {
                where: { id: 'u1' },
                create: { email: 'a' },
                update: { roles: { connect: { id: 'r1' } } },
              },
            },
          },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'd1' },
      data: {
        users: {
          upsert: {
            where: { id: 'u1', AND: [TENANT] },
            create: { email: 'a', organizationId: ORG },
            update: {
              roles: { connect: { id: 'r1', AND: [TENANT_OR_GLOBAL] } },
            },
          },
        },
      },
    });
  });

  it('a link to the tenant itself is held to the tenant’s id', () => {
    expect(update({ organization: { connect: { id: OTHER } } }).data).toEqual({
      organization: { connect: { id: OTHER, AND: [{ id: ORG }] } },
    });
  });

  it('a link to a model that isn’t tenant data passes as written', () => {
    expect(
      scopedNested(
        'Role',
        'update',
        {
          where: { id: 'r1' },
          data: { permissions: { connect: [{ id: 'p1' }] } },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'r1' },
      data: { permissions: { connect: [{ id: 'p1' }] } },
    });
  });

  it('**refuses a nested operation it doesn’t know**, naming it and the field', () => {
    expect(
      refusal(() => update({ roles: { connectMany: [{ id: 'r1' }] } })),
    ).toEqual([
      status.INTERNAL,
      "The tenant-scoped client doesn't know the nested connectMany on User.roles",
    ]);
  });

  it.each([
    ['a createMany that is not an object', { createMany: [{ email: 'a' }] }],
    ['an update item that is not an object', { update: ['r1'] }],
    ['a connect item that is not an object', { connect: ['r1'] }],
  ])('**refuses %s**, never passing it on unscoped', (_, roles) => {
    expect(refusal(() => update({ roles }))).toEqual([
      status.INTERNAL,
      "The tenant-scoped client can't read the nested write on User.roles",
    ]);
  });

  it('refuses a relation field written as something other than its operations', () => {
    expect(refusal(() => update({ roles: 'r1' }))).toEqual([
      status.INTERNAL,
      "The tenant-scoped client can't read the nested write on User.roles",
    ]);
  });
});

describe('scopedNested — where it walks', () => {
  it('walks a top-level upsert’s create and update', () => {
    expect(
      scopedNested(
        'User',
        'upsert',
        {
          where: { id: 'u1' },
          create: { email: 'a', roles: { connect: { id: 'r1' } } },
          update: { roles: { disconnect: { id: 'r2' } } },
        },
        scope,
      ),
    ).toEqual({
      where: { id: 'u1' },
      create: {
        email: 'a',
        roles: { connect: { id: 'r1', AND: [TENANT_OR_GLOBAL] } },
      },
      update: { roles: { disconnect: { id: 'r2', AND: [TENANT_OR_GLOBAL] } } },
    });
  });

  it('leaves reads, deletes and scalar fields alone', () => {
    const read = { where: { id: 'u1' }, include: { roles: true } };
    expect(scopedNested('User', 'findMany', read, scope)).toBe(read);
    const remove = { where: { id: 'u1' } };
    expect(scopedNested('User', 'delete', remove, scope)).toBe(remove);
    expect(
      scopedNested(
        'User',
        'update',
        { where: { id: 'u1' }, data: { fullName: 'A', departmentId: 'd9' } },
        scope,
      ),
    ).toEqual({
      where: { id: 'u1' },
      data: { fullName: 'A', departmentId: 'd9' },
    });
  });
});
