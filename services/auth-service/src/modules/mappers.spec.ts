import { AiModelTier, Gender, OrgStatus } from '@synapsedesk/grpc-proto';
import { toSubscriptionPlanResponse } from './billing/plan.mapper';
import {
  toDepartmentMemberResponse,
  toDepartmentResponse,
} from './departments/department.mapper';
import { toOrganizationResponse } from './organizations/organization.mapper';
import { tenantRoleInclude, toRoleResponse } from './roles/role.mapper';
import {
  toNotificationRecipient,
  toUserResponse,
  toUserSummary,
  toUserSummaryResponse,
} from './users/user.mapper';

const T1 = new Date('2026-03-01T00:00:00Z');
const T2 = new Date('2026-03-02T00:00:00Z');
const at = (date: Date) => ({ seconds: date.getTime() / 1000, nanos: 0 });

const user = {
  id: 'u-1',
  organizationId: 'org-1',
  fullName: 'Ada',
  avatarUrl: 'organizations/org-1/avatars/a.png',
  email: 'ada@example.com',
  isEmailVerified: true,
  phoneNumber: '+84123',
  isPhoneVerified: false,
  dob: new Date('1990-05-06T00:00:00Z'),
  gender: 'FEMALE',
  lastLoginAt: T1,
  isLocked: false,
  lockedUntil: null,
  isTwoFactorEnabled: true,
  createdAt: T1,
  updatedAt: T2,
};

describe('the user mappers', () => {
  it('**carries every field of a user, its avatar as a signed URL**', () => {
    expect(
      toUserResponse(user as never, {
        'organizations/org-1/avatars/a.png': 'https://signed',
      }),
    ).toEqual({
      id: 'u-1',
      organizationId: 'org-1',
      fullName: 'Ada',
      avatarUrl: 'https://signed',
      email: 'ada@example.com',
      isEmailVerified: true,
      phoneNumber: '+84123',
      isPhoneVerified: false,
      dob: '1990-05-06',
      gender: Gender.GENDER_FEMALE,
      lastLoginAt: at(T1),
      isLocked: false,
      lockedUntil: undefined,
      isTwoFactorEnabled: true,
      createdAt: at(T1),
      updatedAt: at(T2),
    });
  });

  it('leaves absent optionals absent: no tenant, avatar, phone or birthday', () => {
    expect(
      toUserResponse({
        ...user,
        organizationId: null,
        avatarUrl: null,
        phoneNumber: null,
        dob: null,
      } as never),
    ).toMatchObject({
      organizationId: undefined,
      avatarUrl: undefined,
      phoneNumber: undefined,
      dob: undefined,
    });
  });

  it('**a summary carries the roles, departments and who deleted it**', () => {
    expect(
      toUserSummaryResponse({
        ...user,
        roles: [
          { id: 'r-1', name: 'Agent' },
          { id: 'r-2', name: 'Admin' },
        ],
        userDepartments: [{ departmentId: 'd-1', isPrimary: true }],
        deletedAt: T2,
        deletedBy: { fullName: 'Grace' },
      } as never),
    ).toMatchObject({
      user: { id: 'u-1' },
      roleIds: ['r-1', 'r-2'],
      roleNames: ['Agent', 'Admin'],
      departmentIds: ['d-1'],
      deletedAt: at(T2),
      deletedByName: 'Grace',
    });
    expect(
      toUserSummaryResponse({
        ...user,
        roles: [],
        userDepartments: [],
        deletedAt: null,
        deletedBy: null,
      } as never).deletedByName,
    ).toBeUndefined();
  });

  it('carries a short summary and a notification recipient', () => {
    expect(
      toUserSummary({
        id: 'u-1',
        fullName: 'Ada',
        avatarUrl: null,
        isLocked: true,
        deletedAt: T1,
      }),
    ).toEqual({
      userId: 'u-1',
      fullName: 'Ada',
      avatarUrl: undefined,
      isLocked: true,
      deletedAt: at(T1),
    });
    const recipient = {
      id: 'u-1',
      email: 'a@b.com',
      fullName: 'Ada',
      quietHoursStart: '22:00',
      quietHoursEnd: '07:00',
      timezone: 'Asia/Ho_Chi_Minh',
    };
    expect(toNotificationRecipient(recipient)).toEqual({
      userId: 'u-1',
      email: 'a@b.com',
      fullName: 'Ada',
      quietHoursStart: '22:00',
      quietHoursEnd: '07:00',
      timezone: 'Asia/Ho_Chi_Minh',
    });
    expect(
      toNotificationRecipient({
        ...recipient,
        quietHoursStart: null,
        quietHoursEnd: null,
        timezone: null,
      }),
    ).toMatchObject({
      quietHoursStart: undefined,
      quietHoursEnd: undefined,
      timezone: undefined,
    });
  });
});

describe('the role mapper', () => {
  const role = {
    id: 'r-1',
    name: 'Agent',
    description: 'Answers tickets',
    organizationId: 'org-1',
    isSystemRole: false,
    userAssigned: 4,
    permissions: [{ code: 'tickets.read' }, { code: 'tickets.reply' }],
    createdAt: T1,
    updatedAt: T2,
  };

  it('**a tenant role carries its own count**', () => {
    expect(toRoleResponse({ ...role, _count: { users: 9 } } as never)).toEqual({
      id: 'r-1',
      name: 'Agent',
      description: 'Answers tickets',
      isSystemRole: false,
      userAssigned: 4,
      permissionCodes: ['tickets.read', 'tickets.reply'],
      createdAt: at(T1),
      updatedAt: at(T2),
    });
  });

  it('**a system role counts the tenant’s users, and is only system with no tenant**', () => {
    const system = { ...role, organizationId: null, isSystemRole: true };

    expect(
      toRoleResponse({ ...system, _count: { users: 9 } } as never),
    ).toMatchObject({
      isSystemRole: true,
      userAssigned: 9,
    });
    expect(toRoleResponse(system as never).userAssigned).toBe(4);
    expect(
      toRoleResponse({ ...role, isSystemRole: true } as never).isSystemRole,
    ).toBe(false);
    expect(
      toRoleResponse({ ...role, description: null } as never).description,
    ).toBeUndefined();
  });

  it('counts a system role’s users in the tenant only', () => {
    expect(tenantRoleInclude('org-1')).toEqual({
      permissions: { select: { code: true } },
      _count: { select: { users: { where: { organizationId: 'org-1' } } } },
    });
  });
});

describe('the organization, department and plan mappers', () => {
  const organization = {
    id: 'org-1',
    name: 'Acme',
    slug: 'acme',
    domain: 'acme.test',
    status: 'ACTIVE',
    enforceTwoFactor: true,
    allowedEmailDomains: ['acme.test'],
    maxAgentSeats: 10,
    maxStorageBytes: BigInt(5000),
    monthlyAiTokenBudget: BigInt(7000),
    aiModelTier: 'QUALITY',
    maxDocumentBytes: BigInt(100),
    maxAttachmentBytes: BigInt(200),
    maxDocumentUploads: 50,
    maxAnalyticsRangeDays: 90,
    billingCycleStart: T1,
    maxDocumentBytesOverride: BigInt(80),
    maxAttachmentBytesOverride: BigInt(150),
    maxAttachmentsPerMessageOverride: 3,
    createdAt: T1,
    updatedAt: T2,
  };

  it('**carries every field of an organization, its byte counts as numbers**', () => {
    expect(toOrganizationResponse(organization as never)).toEqual({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      domain: 'acme.test',
      status: OrgStatus.ORG_STATUS_ACTIVE,
      enforceTwoFactor: true,
      allowedEmailDomains: ['acme.test'],
      maxAgentSeats: 10,
      maxStorageBytes: 5000,
      monthlyAiTokenBudget: 7000,
      aiModelTier: AiModelTier.AI_MODEL_TIER_QUALITY,
      maxDocumentBytes: 100,
      maxAttachmentBytes: 200,
      maxDocumentUploads: 50,
      maxAnalyticsRangeDays: 90,
      billingCycleStart: at(T1),
      maxDocumentBytesOverride: 80,
      maxAttachmentBytesOverride: 150,
      maxAttachmentsPerMessageOverride: 3,
      createdAt: at(T1),
      updatedAt: at(T2),
    });
  });

  it('**no override reads as absent, never as zero**', () => {
    expect(
      toOrganizationResponse({
        ...organization,
        domain: null,
        maxDocumentBytesOverride: null,
        maxAttachmentBytesOverride: null,
        maxAttachmentsPerMessageOverride: null,
      } as never),
    ).toMatchObject({
      domain: undefined,
      maxDocumentBytesOverride: undefined,
      maxAttachmentBytesOverride: undefined,
      maxAttachmentsPerMessageOverride: undefined,
    });
  });

  it('carries a department, its member count and who deleted it, and a member', () => {
    const department = {
      id: 'd-1',
      name: 'IT',
      description: 'Help desk',
      _count: { userDepartments: 3 },
      deletedAt: T2,
      deletedBy: { fullName: 'Grace' },
      createdAt: T1,
      updatedAt: T2,
    };

    expect(toDepartmentResponse(department as never)).toEqual({
      id: 'd-1',
      name: 'IT',
      description: 'Help desk',
      memberCount: 3,
      deletedAt: at(T2),
      deletedByName: 'Grace',
      createdAt: at(T1),
      updatedAt: at(T2),
    });
    expect(
      toDepartmentResponse({
        ...department,
        description: null,
        deletedBy: null,
      } as never),
    ).toMatchObject({ description: undefined, deletedByName: undefined });
    expect(
      toDepartmentMemberResponse({
        isPrimary: true,
        assignedAt: T1,
        user: user as never,
        assignedBy: null,
      }),
    ).toMatchObject({
      user: { id: 'u-1' },
      isPrimary: true,
      assignedByName: undefined,
      assignedAt: at(T1),
    });
    expect(
      toDepartmentMemberResponse({
        isPrimary: false,
        assignedAt: T1,
        user: user as never,
        assignedBy: { fullName: 'Lin' },
      }).assignedByName,
    ).toBe('Lin');
  });

  it('**carries a plan, its prices and its subscriber count**', () => {
    const plan = {
      id: 'p-1',
      name: 'Pro',
      stripeProductId: 'prod_1',
      maxAgentSeats: 10,
      maxStorageBytes: BigInt(5000),
      monthlyAiTokenBudget: BigInt(7000),
      aiModelTier: 'FAST',
      maxDocumentBytes: BigInt(100),
      maxAttachmentBytes: BigInt(200),
      maxDocumentUploads: 50,
      maxAnalyticsRangeDays: 90,
      isActive: true,
      prices: [
        {
          id: 'pr-1',
          stripePriceId: 'price_1',
          interval: 'month',
          unitAmount: 900,
          currency: 'usd',
        },
        {
          id: 'pr-2',
          stripePriceId: 'price_2',
          interval: 'year',
          unitAmount: null,
          currency: null,
        },
      ],
      _count: { organizations: 4 },
      createdAt: T1,
      updatedAt: T2,
      deletedAt: null,
    };

    expect(toSubscriptionPlanResponse(plan as never)).toEqual({
      id: 'p-1',
      name: 'Pro',
      stripeProductId: 'prod_1',
      maxAgentSeats: 10,
      maxStorageBytes: 5000,
      monthlyAiTokenBudget: 7000,
      aiModelTier: AiModelTier.AI_MODEL_TIER_FAST,
      maxDocumentBytes: 100,
      maxAttachmentBytes: 200,
      maxDocumentUploads: 50,
      maxAnalyticsRangeDays: 90,
      isActive: true,
      prices: [
        {
          id: 'pr-1',
          stripePriceId: 'price_1',
          interval: 'month',
          unitAmount: 900,
          currency: 'usd',
        },
        {
          id: 'pr-2',
          stripePriceId: 'price_2',
          interval: 'year',
          unitAmount: undefined,
          currency: undefined,
        },
      ],
      subscriberCount: 4,
      createdAt: at(T1),
      updatedAt: at(T2),
      deletedAt: undefined,
    });
    expect(
      toSubscriptionPlanResponse({
        ...plan,
        stripeProductId: null,
        deletedAt: T2,
      } as never),
    ).toMatchObject({ stripeProductId: undefined, deletedAt: at(T2) });
  });
});
