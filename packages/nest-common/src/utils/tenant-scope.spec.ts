import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type { CallerContext } from '@synapsedesk/contracts';
import {
  requireActor,
  requireActorOrSystem,
  requireSelf,
  requireSuperAdmin,
  requireSystem,
  requireTenant,
} from './tenant-scope';

const caller = (overrides: Partial<CallerContext> = {}): CallerContext => ({
  ip: '127.0.0.1',
  userAgent: 'jest',
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: [],
  permissionCodes: [],
  isEmailVerified: true,
  ...overrides,
});
const anonymous = caller({ sub: null, organizationId: null });
const system = caller({ sub: null, isSystem: true });
const superAdmin = caller({ organizationId: null, isSuperAdmin: true });

/** The refusal `run` throws, as `[code, message]`, or `'returned'`. */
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

describe('requireTenant', () => {
  it("is a member's tenant", () => {
    expect(requireTenant(caller())).toBe('org-1');
  });

  it("is a system caller's tenant too", () => {
    expect(requireTenant(system)).toBe('org-1');
  });

  it('refuses a caller with no identity as unauthenticated', () => {
    expect(refusal(() => requireTenant(anonymous))).toEqual([
      status.UNAUTHENTICATED,
      'This operation requires an authenticated caller',
    ]);
  });

  it('refuses a caller with no tenant, a Super Admin included', () => {
    expect(refusal(() => requireTenant(superAdmin))).toEqual([
      status.FAILED_PRECONDITION,
      'This operation is scoped to a tenant; use the platform API',
    ]);
    expect(
      refusal(() =>
        requireTenant(
          caller({ sub: null, isSystem: true, organizationId: null }),
        ),
      ),
    ).toEqual([
      status.FAILED_PRECONDITION,
      'This operation is scoped to a tenant; use the platform API',
    ]);
  });
});

describe('requireActor and requireActorOrSystem', () => {
  it('is the user acting', () => {
    expect(requireActor(caller())).toBe('u-1');
    expect(requireActorOrSystem(caller())).toBe('u-1');
  });

  it('a system caller has no actor: refused by one, null from the other', () => {
    expect(refusal(() => requireActor(system))).toEqual([
      status.UNAUTHENTICATED,
      'This operation requires an authenticated caller',
    ]);
    expect(requireActorOrSystem(system)).toBeNull();
  });

  it('refuses a caller with no identity in both', () => {
    expect(refusal(() => requireActorOrSystem(anonymous))).toEqual([
      status.UNAUTHENTICATED,
      'This operation requires an authenticated caller',
    ]);
  });
});

describe('requireSelf', () => {
  it('is the id when the caller is that user', () => {
    expect(requireSelf(caller(), 'u-1')).toBe('u-1');
  });

  it("answers another user's id, or no identity, as not found", () => {
    for (const context of [caller(), anonymous]) {
      expect(refusal(() => requireSelf(context, 'u-2'))).toEqual([
        status.NOT_FOUND,
        'User not found',
      ]);
    }
  });
});

describe('requireSuperAdmin and requireSystem', () => {
  it('let their own caller through', () => {
    expect(refusal(() => requireSuperAdmin(superAdmin))).toBe('returned');
    expect(refusal(() => requireSystem(system))).toBe('returned');
  });

  it('refuse everyone else', () => {
    expect(refusal(() => requireSuperAdmin(caller()))).toEqual([
      status.PERMISSION_DENIED,
      'This operation is for platform Super Admins only',
    ]);
    for (const context of [caller(), superAdmin]) {
      expect(refusal(() => requireSystem(context))).toEqual([
        status.PERMISSION_DENIED,
        'This lookup is for background jobs only',
      ]);
    }
  });
});
