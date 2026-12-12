import type { Metadata } from '@grpc/grpc-js';
import { systemContext, type CallerContext } from '@synapsedesk/contracts';
import { packRequestContext } from '@synapsedesk/grpc-proto';
import { AuthGrpcController } from './auth/auth-grpc.controller';
import { TwoFactorAuthGrpcController } from './auth/two-factor-auth-grpc.controller';
import { BillingGrpcController } from './billing/billing-grpc.controller';
import { DepartmentsGrpcController } from './departments/departments-grpc.controller';
import { InvitationsGrpcController } from './invitations/invitations-grpc.controller';
import { OrganizationsGrpcController } from './organizations/organizations-grpc.controller';
import { OtpGrpcController } from './otp/otp-grpc.controller';
import { PlatformGrpcController } from './platform/platform-grpc.controller';
import { RolesGrpcController } from './roles/roles-grpc.controller';
import { SessionsGrpcController } from './sessions/sessions-grpc.controller';
import { UsersGrpcController } from './users/users-grpc.controller';

type Call = { method: string; args: unknown[] };

/** A controller over recording fakes: every dependency answers any call. */
function build<T>(Controller: new (...deps: never[]) => T) {
  const calls: Call[] = [];
  const deps = Array.from(
    { length: Controller.length },
    () =>
      new Proxy(
        {},
        {
          get:
            (_target, method: string) =>
            (...args: unknown[]) => {
              calls.push({ method, args });
              return Promise.resolve(`answer:${method}`);
            },
        },
      ),
  );
  return { controller: new Controller(...(deps as never[])), calls };
}

const member: CallerContext = {
  ip: '10.0.0.1',
  userAgent: 'jest',
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: [],
  permissionCodes: [],
  isEmailVerified: true,
};
const CALLERS = {
  member: packRequestContext(member),
  super: packRequestContext({
    ...member,
    isSuperAdmin: true,
    organizationId: null,
  }),
  system: packRequestContext(systemContext('org-1')),
};
const request = {
  id: 'r-1',
  userId: 'u-1',
  planId: 'p-1',
  organizationId: 'org-1',
  marker: 'm',
};

/** What an argument token stands for. */
const TOKENS = {
  R: request,
  C: expect.objectContaining({ sub: 'u-1', organizationId: 'org-1' }),
  S: expect.objectContaining({ sub: 'u-1', isSuperAdmin: true }),
  O: { ip: '10.0.0.1', userAgent: 'jest' },
  planId: 'p-1',
  userId: 'u-1',
} as const;
type Token = keyof typeof TOKENS;

/**
 * Each method that is not "the same-named method, request and caller":
 * what it calls, with what, and who it serves. A guarded method is also
 * called by a member, and must refuse before calling anything.
 */
type Rule = {
  call?: string;
  args: Token[];
  as?: 'super' | 'system';
  self?: true;
};
const RULES: Record<string, Record<string, Rule>> = {
  AuthGrpcController: {
    register: { args: ['R', 'O'] },
    login: { args: ['R', 'O'] },
    googleSignIn: { args: ['R', 'O'] },
    loginWithTenant: { args: ['R', 'O'] },
    logout: { args: ['R'] },
    refreshToken: { args: ['R', 'O'] },
    forgotPassword: { args: ['R', 'O'] },
    validatePasswordResetToken: { args: ['R'] },
    resetPassword: { args: ['R'] },
    logoutAll: { args: ['C'] },
  },
  TwoFactorAuthGrpcController: {
    generateTwoFactor: { args: ['R'], self: true },
    activateTwoFactor: { args: ['R', 'O'], self: true },
    authenticateTwoFactor: { args: ['R', 'O'] },
    disableTwoFactor: { args: ['R'], self: true },
    regenerateBackupCodes: { args: ['R'], self: true },
    getBackupCodesStatus: { args: ['R'], self: true },
  },
  BillingGrpcController: {
    getSubscription: { args: ['C'] },
    listPublicPlans: { args: [] },
    listTenantPlans: { args: ['C'] },
  },
  InvitationsGrpcController: {
    createInvitations: { args: ['R', 'O'] },
    listInvitations: { args: ['R'] },
    resendInvitation: { args: ['R', 'O'] },
    revokeInvitation: { args: ['R', 'O'] },
    previewInvitation: { args: ['R'] },
    acceptInvitation: { args: ['R', 'O'] },
    expireStaleInvitations: { args: [] },
    getInvitation: { args: ['R'] },
  },
  OrganizationsGrpcController: {
    getCurrentOrganization: { args: ['C'] },
    resolveOrgByInboundToken: { args: ['R'] },
    getInboundToken: { args: ['R'] },
    issueInboundToken: { args: ['C'] },
    revokeInboundToken: { args: ['C'] },
    getOrganizationStatus: { args: ['R'] },
    getOrganizationSettings: { args: ['C'] },
    getOrganizationUsage: { args: ['C'] },
    getOrganizationEntitlements: { args: ['C'] },
    listOrganizationTimezones: { args: ['R'], as: 'system' },
    listOrganizationCycles: { args: ['R'], as: 'system' },
    getOnboarding: { args: ['C'] },
  },
  OtpGrpcController: {
    requestEmailVerification: { args: ['R'], self: true },
    verifyEmail: { args: ['R'], self: true },
    requestPhoneVerification: { args: ['R'], self: true },
    verifyPhone: { args: ['R'], self: true },
    getOtpStatus: { args: ['R'], self: true },
  },
  PlatformGrpcController: {
    listOrganizations: { args: ['R'], as: 'super' },
    createOrganization: { args: ['R', 'S', 'O'], as: 'super' },
    getOrganization: { args: ['R'], as: 'super' },
    getOrganizationUsage: { args: ['R', 'S'], as: 'super' },
    updateOrganization: { args: ['R', 'S'], as: 'super' },
    setOrganizationStatus: { args: ['R', 'S'], as: 'super' },
    resetBillingCycle: { args: ['R', 'S'], as: 'super' },
    offboardOrganization: { args: ['R', 'S'], as: 'super' },
    restoreOrganization: { args: ['R', 'S'], as: 'super' },
    listUsers: { args: ['R'], as: 'super' },
    listGlobalRoles: { args: ['R'], as: 'super' },
    createGlobalRole: { args: ['R', 'S'], as: 'super' },
    listPlans: { args: ['R', 'S'], as: 'super' },
    createPlan: { args: ['R', 'S'], as: 'super' },
    getPlan: { args: ['planId', 'S'], as: 'super' },
    updatePlan: { args: ['R', 'S'], as: 'super' },
    applyPlan: { args: ['R', 'S'], as: 'super' },
    assignPlan: { args: ['R', 'S'], as: 'super' },
    releasePlan: { args: ['R', 'S'], as: 'super' },
    getMetrics: { args: [], as: 'super' },
    getFinanceSnapshot: { call: 'getSnapshot', args: [], as: 'super' },
    listBillingEvents: { call: 'listEvents', args: ['R'], as: 'super' },
    resolveAuditNames: { args: ['R', 'S'], as: 'super' },
  },
  RolesGrpcController: { listPermissions: { args: [] } },
  SessionsGrpcController: { revokeAllTrust: { args: ['C'] } },
  UsersGrpcController: {
    getCurrentUser: { args: ['userId'], self: true },
    listPermissionHolders: { args: ['R'], as: 'system' },
    resolveInboundSender: { args: ['R'], as: 'system' },
    listUsersByIds: { args: ['R'] },
    deleteAvatar: { args: ['C'] },
  },
};
/** Their own rows below. */
const OWN_ROWS = new Set([
  'deletePlan',
  'getAuthJobHealth',
  'handleStripeWebhook',
]);

const CONTROLLERS = {
  AuthGrpcController,
  TwoFactorAuthGrpcController,
  BillingGrpcController,
  DepartmentsGrpcController,
  InvitationsGrpcController,
  OrganizationsGrpcController,
  OtpGrpcController,
  PlatformGrpcController,
  RolesGrpcController,
  SessionsGrpcController,
  UsersGrpcController,
} as const;
type Name = keyof typeof CONTROLLERS;

const cases = (Object.keys(CONTROLLERS) as Name[]).flatMap((name) =>
  Object.getOwnPropertyNames(CONTROLLERS[name].prototype)
    .filter(
      (method) =>
        method !== 'constructor' &&
        method !== 'superAdmin' &&
        !OWN_ROWS.has(method),
    )
    .map((method) => [name, method] as const),
);
const invoke = (name: Name, method: string, metadata: Metadata) => {
  const { controller, calls } = build(CONTROLLERS[name] as never);
  // Through a promise, so a guard's synchronous throw reads as a rejection.
  const result = Promise.resolve().then(() =>
    (controller as Record<string, (r: unknown, m: Metadata) => unknown>)[
      method
    ](request, metadata),
  );
  return { result, calls };
};

describe('the auth gRPC controllers', () => {
  it('reach every controller method (a control)', () => {
    expect(cases.length).toBeGreaterThan(90);
  });

  it.each(cases)(
    '**%s.%s hands its service what it needs, and answers with its answer**',
    async (name, method) => {
      const rule = RULES[name]?.[method] ?? { args: ['R', 'C'] };
      const { result, calls } = invoke(
        name,
        method,
        CALLERS[rule.as ?? 'member'],
      );

      await expect(result).resolves.toBe(`answer:${rule.call ?? method}`);
      expect(calls).toEqual([
        {
          method: rule.call ?? method,
          args: rule.args.map((token) => TOKENS[token]),
        },
      ]);
    },
  );

  const guarded = cases.filter(
    ([name, method]) =>
      RULES[name]?.[method]?.as || RULES[name]?.[method]?.self,
  );

  it.each(guarded)(
    '**%s.%s refuses a caller it does not serve, before calling anything**',
    async (name, method) => {
      const rule = RULES[name][method];
      // A self-only method refuses another user; the others refuse a plain member.
      const caller = rule.self
        ? packRequestContext({ ...member, sub: 'u-2' })
        : CALLERS.member;
      const { result, calls } = invoke(name, method, caller);

      await expect(result).rejects.toBeDefined();
      expect(calls).toEqual([]);
    },
  );
});

describe('the auth controllers’ own rows', () => {
  it('**listing users by id for another tenant answers nothing, asking nothing**', async () => {
    const { controller, calls } = build(UsersGrpcController);

    await expect(
      controller.listUsersByIds(
        { ...request, organizationId: 'org-2' } as never,
        CALLERS.member,
      ),
    ).resolves.toEqual({ items: [], summaries: [] });
    expect(calls).toEqual([]);
  });

  it('**deleting a plan answers whether it was deleted**, for a Super Admin only', async () => {
    const { controller, calls } = build(PlatformGrpcController);

    await expect(
      controller.deletePlan(request as never, CALLERS.super),
    ).resolves.toEqual({
      deleted: 'answer:deletePlan',
    });
    expect(calls).toEqual([{ method: 'deletePlan', args: ['p-1', TOKENS.S] }]);
    await expect(
      controller.deletePlan(request as never, CALLERS.member),
    ).rejects.toBeDefined();
  });

  it('**a Stripe webhook hands the writer the raw payload and signature, and answers its outcome**', async () => {
    const handle = jest.fn().mockResolvedValue({
      status: 'PROCESSED',
      billingEventId: 'be-1',
      extra: 1,
    });
    const controller = new BillingGrpcController(
      {} as never,
      { handle } as never,
      {} as never,
    );

    await expect(
      controller.handleStripeWebhook({
        payload: new Uint8Array([123, 125]),
        signature: 't=1,v1=x',
      }),
    ).resolves.toEqual({ status: 'PROCESSED', billingEventId: 'be-1' });
    expect(handle).toHaveBeenCalledWith(Buffer.from('{}'), 't=1,v1=x');
  });

  it('maps each job’s health, an absent time or error as absent', async () => {
    const list = jest.fn().mockResolvedValue([
      {
        jobName: 'a',
        lastStartedAt: new Date('2026-03-01T00:00:00Z'),
        lastSucceededAt: new Date('2026-03-01T00:00:01Z'),
        lastDurationMs: 1000,
        lastError: 'boom',
        consecutiveFailures: 2,
      },
      {
        jobName: 'b',
        lastStartedAt: null,
        lastSucceededAt: null,
        lastDurationMs: null,
        lastError: null,
        consecutiveFailures: 0,
      },
    ]);
    const controller = new PlatformGrpcController(
      {} as never,
      {} as never,
      { list } as never,
      {} as never,
    );

    await expect(controller.getAuthJobHealth()).resolves.toEqual({
      items: [
        {
          jobName: 'a',
          lastStartedAt: { seconds: 1772323200, nanos: 0 },
          lastSucceededAt: { seconds: 1772323201, nanos: 0 },
          lastDurationMs: 1000,
          lastError: 'boom',
          consecutiveFailures: 2,
        },
        {
          jobName: 'b',
          lastStartedAt: undefined,
          lastSucceededAt: undefined,
          lastDurationMs: undefined,
          lastError: undefined,
          consecutiveFailures: 0,
        },
      ],
    });
  });
});
