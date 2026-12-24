import { Metadata, status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  GRPC_CONTEXT_METADATA,
  type CallerContext,
} from '@synapsedesk/contracts';
import {
  packRequestContext,
  unpackCallerContext,
  unpackRequestOrigin,
} from './metadata';

const member: CallerContext = {
  ip: '10.0.0.1',
  userAgent: 'jest',
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: ['d-1', 'd-2'],
  permissionCodes: ['ticket.create', 'department.read'],
  isEmailVerified: true,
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

describe('the caller context across a hop: the two lists', () => {
  it('**round-trips both lists**, as packRequestContext writes them', () => {
    const unpacked = unpackCallerContext(packRequestContext(member));

    expect(unpacked.departmentIds).toEqual(['d-1', 'd-2']);
    expect(unpacked.permissionCodes).toEqual([
      'ticket.create',
      'department.read',
    ]);
  });

  it('**drops a permission code this build does not know**', () => {
    const metadata = new Metadata();
    metadata.set(
      GRPC_CONTEXT_METADATA.permissionCodes,
      '["ticket.read.all","ticket.teleport"]',
    );

    expect(unpackCallerContext(metadata).permissionCodes).toEqual([
      'ticket.read.all',
    ]);
  });

  it('reads an absent list as empty', () => {
    const unpacked = unpackCallerContext(new Metadata());

    expect(unpacked.departmentIds).toEqual([]);
    expect(unpacked.permissionCodes).toEqual([]);
  });

  it.each([
    ['not JSON', 'ticket.read'],
    ['not a list', '{"0":"ticket.read"}'],
    ['a list holding a non-string', '["ticket.read",7]'],
    ['JSON null', 'null'],
  ])(
    '**refuses a permission list that is %s**, naming the key, never reading it as no permissions',
    (_, raw) => {
      const metadata = packRequestContext(member);
      metadata.set(GRPC_CONTEXT_METADATA.permissionCodes, raw);

      expect(refusal(() => unpackCallerContext(metadata))).toEqual([
        status.INTERNAL,
        'The permission_codes metadata is not a JSON list of strings',
      ]);
    },
  );

  it('refuses a malformed department list the same way', () => {
    const metadata = packRequestContext(member);
    metadata.set(GRPC_CONTEXT_METADATA.departmentIds, '[1,2]');

    expect(refusal(() => unpackCallerContext(metadata))).toEqual([
      status.INTERNAL,
      'The department_ids metadata is not a JSON list of strings',
    ]);
  });
});

describe('the caller context across a hop: who is calling', () => {
  it('**a member arrives as the same member**', () => {
    expect(unpackCallerContext(packRequestContext(member))).toEqual(member);
  });

  it('**a system caller arrives with no user**, however its context reads', () => {
    const unpacked = unpackCallerContext(
      packRequestContext({ ...member, sub: 'u-ignored', isSystem: true }),
    );

    expect(unpacked.isSystem).toBe(true);
    expect(unpacked.sub).toBeNull();
    expect(unpacked.organizationId).toBe('org-1');
  });

  it('a Super Admin arrives with no tenant and the flag', () => {
    const unpacked = unpackCallerContext(
      packRequestContext({
        ...member,
        organizationId: null,
        isSuperAdmin: true,
      }),
    );

    expect(unpacked.organizationId).toBeNull();
    expect(unpacked.isSuperAdmin).toBe(true);
    expect(unpacked).not.toHaveProperty('isSystem');
  });

  it('**an origin alone carries no identity**: no user, no tenant, nothing granted', () => {
    const metadata = packRequestContext({ ip: '10.0.0.9', userAgent: 'curl' });

    expect(unpackRequestOrigin(metadata)).toEqual({
      ip: '10.0.0.9',
      userAgent: 'curl',
    });
    expect(unpackCallerContext(metadata)).toEqual({
      ip: '10.0.0.9',
      userAgent: 'curl',
      sub: null,
      organizationId: null,
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: false,
    });
  });

  it('reads no metadata at all as no one', () => {
    expect(unpackCallerContext(undefined)).toEqual({
      ip: '',
      userAgent: '',
      sub: null,
      organizationId: null,
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: false,
    });
  });
});

describe('what the packed metadata leaves out', () => {
  const keys = (context: object) =>
    Object.keys(packRequestContext(context as CallerContext).getMap()).sort();

  it('**a system call sends no user id**, which a peer would read as the text "null"', () => {
    expect(
      packRequestContext({ ...member, sub: null, isSystem: true }).get(
        GRPC_CONTEXT_METADATA.userId,
      ),
    ).toEqual([]);
  });

  it('a context with no user and not the system sends no user id', () => {
    expect(
      packRequestContext({ ...member, sub: null }).get(
        GRPC_CONTEXT_METADATA.userId,
      ),
    ).toEqual([]);
  });

  it('a Super Admin sends no tenant, rather than an empty or "null" one', () => {
    expect(
      packRequestContext({
        ...member,
        organizationId: null,
        isSuperAdmin: true,
      }).get(GRPC_CONTEXT_METADATA.organizationId),
    ).toEqual([]);
  });

  it('a context that says isSystem: false is a user, not the system', () => {
    const unpacked = unpackCallerContext(
      packRequestContext({ ...member, isSystem: false } as never),
    );

    expect(unpacked).not.toHaveProperty('isSystem');
    expect(unpacked.sub).toBe('u-1');
  });

  it('**an origin alone packs only its address and agent**', () => {
    expect(keys({ ip: '10.0.0.9', userAgent: 'curl' })).toEqual(
      [GRPC_CONTEXT_METADATA.ip, GRPC_CONTEXT_METADATA.userAgent].sort(),
    );
  });
});
