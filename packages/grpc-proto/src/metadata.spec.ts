import { Metadata, status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  GRPC_CONTEXT_METADATA,
  type CallerContext,
} from '@synapsedesk/contracts';
import { packRequestContext, unpackCallerContext } from './metadata';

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
