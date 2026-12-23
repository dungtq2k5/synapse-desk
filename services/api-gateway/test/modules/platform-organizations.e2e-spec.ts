import { status as GrpcStatus } from '@grpc/grpc-js';
import { of, throwError } from 'rxjs';
import { AiModelTier, OrgStatus } from '@synapsedesk/grpc-proto';
import { UsageUnavailableReason } from '@synapsedesk/contracts';
import {
  API,
  E2eFixture,
  authenticatedAgent,
  bootstrapE2eTest,
} from '../utils';
import { grpcError, timestamp } from '../fixtures/wire';

/**
 * `GET /platform/organizations/{id}`: the organization with its meters, each
 * from the service that counts it — seats and the AI allowance from auth,
 * storage's bytes from ingestion against the organization's own limit.
 */
describe('Platform organizations (e2e)', () => {
  let fx: E2eFixture;

  const superAdmin = () =>
    authenticatedAgent(fx.app, { isSuperAdmin: true, organizationId: null });

  const organizationId = '11111111-2222-4333-8444-555555555555';
  const GIB = 1024 ** 3;

  const wireOrganization = () => ({
    organization: {
      id: organizationId,
      name: 'Northwind Health',
      slug: 'northwind',
      status: OrgStatus.ORG_STATUS_ACTIVE,
      enforceTwoFactor: false,
      allowedEmailDomains: [],
      maxAgentSeats: 25,
      maxStorageBytes: 50 * GIB,
      monthlyAiTokenBudget: 10_000_000,
      aiModelTier: AiModelTier.AI_MODEL_TIER_QUALITY,
      billingCycleStart: timestamp(),
      maxDocumentBytes: 25 * 1024 * 1024,
      maxAttachmentBytes: 5 * 1024 * 1024,
      maxDocumentUploads: 10_000,
      maxAnalyticsRangeDays: 180,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    },
    userCount: 18,
    pendingInvitationCount: 2,
    departmentCount: 4,
    planName: 'Pro',
    billedThroughStripe: true,
    statusChangedAt: timestamp(new Date('2026-09-01T00:00:00Z')),
    entitlementsPinned: false,
    planAssigned: false,
  });

  const wireUsage = () => ({
    seats: { available: true, used: 20, limit: 25 },
    storage: {
      available: false,
      unavailableReason: UsageUnavailableReason.READ_FAILED,
    },
    aiTokens: { available: true, used: 4_590_000, limit: 10_000_000 },
    billingCycleStart: timestamp(),
    cycleResetsAt: timestamp(),
    aiModelTier: AiModelTier.AI_MODEL_TIER_QUALITY,
    planName: 'Pro',
  });

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    fx.stubs.platform.getOrganization.mockReturnValue(of(wireOrganization()));
    fx.stubs.platform.getOrganizationUsage.mockReturnValue(of(wireUsage()));
    fx.stubs.ingestionPlatform.getPlatformUsage.mockReturnValue(
      of({
        usage: [{ organizationId, usedBytes: 12 * GIB, documentCount: 340 }],
      }),
    );
  });

  afterAll(() => fx.close());

  it('composes seats and the allowance from auth, storage from ingestion', async () => {
    const response = await superAdmin()
      .get(`${API}/platform/organizations/${organizationId}`)
      .expect(200);

    expect(response.body.data.userCount).toBe(18);
    expect(response.body.data.usage).toEqual({
      seats: { available: true, used: 20, limit: 25, unavailableReason: null },
      storage: {
        available: true,
        used: 12 * GIB,
        limit: 50 * GIB,
        unavailableReason: null,
      },
      aiTokens: {
        available: true,
        used: 4_590_000,
        limit: 10_000_000,
        unavailableReason: null,
      },
    });
    expect(fx.stubs.platform.getOrganizationUsage.mock.calls[0][0]).toEqual({
      organizationId,
    });
    expect(
      fx.stubs.ingestionPlatform.getPlatformUsage.mock.calls[0][0],
    ).toEqual({ organizationIds: [organizationId] });
  });

  it('a leg that fails is READ_FAILED on its meters, and the page still loads', async () => {
    fx.stubs.platform.getOrganizationUsage.mockReturnValue(
      throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
    );
    fx.stubs.ingestionPlatform.getPlatformUsage.mockReturnValue(
      throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
    );

    const response = await superAdmin()
      .get(`${API}/platform/organizations/${organizationId}`)
      .expect(200);

    const failed = {
      available: false,
      used: null,
      limit: null,
      unavailableReason: 'READ_FAILED',
    };
    expect(response.body.data.usage).toEqual({
      seats: failed,
      storage: failed,
      aiTokens: failed,
    });
    expect(response.body.data.organization.name).toBe('Northwind Health');
  });

  it('names the AI model tier its plan gives it', async () => {
    const response = await superAdmin()
      .get(`${API}/platform/organizations/${organizationId}`)
      .expect(200);

    expect(response.body.data.aiModelTier).toBe('QUALITY');
  });

  it('names the plan, whether Stripe grants it, and when the status changed', async () => {
    const response = await superAdmin()
      .get(`${API}/platform/organizations/${organizationId}`)
      .expect(200);

    expect(response.body.data).toMatchObject({
      planName: 'Pro',
      billedThroughStripe: true,
      statusChangedAt: '2026-09-01T00:00:00.000Z',
    });
  });

  it('says whether the plan is assigned and the limits pinned, and a PATCH can pin them', async () => {
    fx.stubs.platform.updateOrganization.mockReturnValue(
      of({ ...wireOrganization(), entitlementsPinned: true }),
    );

    const response = await superAdmin()
      .patch(`${API}/platform/organizations/${organizationId}`)
      .send({ entitlementsPinned: true })
      .expect(200);

    expect(response.body.data).toMatchObject({
      entitlementsPinned: true,
      planAssigned: false,
    });
    expect(fx.stubs.platform.updateOrganization).toHaveBeenCalledWith(
      { organizationId, entitlementsPinned: true },
      expect.anything(),
    );
  });

  it.each([
    ['tidied', ' Acme.COM ', 'acme.com'],
    ['cleared by the empty string', '', ''],
  ])('a domain is %s before it is sent', async (_what, domain, sent) => {
    fx.stubs.platform.updateOrganization.mockReturnValue(
      of(wireOrganization()),
    );

    await superAdmin()
      .patch(`${API}/platform/organizations/${organizationId}`)
      .send({ domain })
      .expect(200);

    expect(fx.stubs.platform.updateOrganization).toHaveBeenCalledWith(
      { organizationId, domain: sent },
      expect.anything(),
    );
  });

  it('**what is not a domain is a 400**, as in the tenant’s own settings', async () => {
    fx.stubs.platform.updateOrganization.mockReset();

    await superAdmin()
      .patch(`${API}/platform/organizations/${organizationId}`)
      .send({ domain: 'not a domain' })
      .expect(400);

    expect(fx.stubs.platform.updateOrganization).not.toHaveBeenCalled();
  });

  it('a status change answers how many sessions it ended', async () => {
    fx.stubs.platform.setOrganizationStatus.mockReturnValue(
      of({ ...wireOrganization(), revokedSessionCount: 7 }),
    );

    const response = await superAdmin()
      .post(`${API}/platform/organizations/${organizationId}/status`)
      .send({ status: 'FROZEN', reason: 'abuse' })
      .expect(200);

    expect(response.body.data.revokedSessionCount).toBe(7);
    // The status and its reason reach auth-service for the organization named.
    expect(
      fx.stubs.platform.setOrganizationStatus.mock.calls[0][0],
    ).toMatchObject({ organizationId, reason: 'abuse' });
    expect(response.body.data.organization.name).toBe('Northwind Health');
  });

  it('a taken address is a 409 with the server’s sentence', async () => {
    fx.stubs.platform.createOrganization.mockReturnValue(
      throwError(() =>
        grpcError(
          GrpcStatus.ALREADY_EXISTS,
          'That address is already taken by another organization.',
        ),
      ),
    );

    const response = await superAdmin()
      .post(`${API}/platform/organizations`)
      .send({
        name: 'Contoso',
        slug: 'contoso',
        adminEmail: 'admin@contoso.test',
        adminFullName: 'Admin',
        allowedEmailDomains: [],
      })
      .expect(409);

    // The gateway's "!" stays (the console's review, answer 10).
    expect(response.body.error).toBe(
      'That address is already taken by another organization!',
    );
    expect(fx.stubs.platform.createOrganization.mock.calls[0][0]).toMatchObject(
      {
        name: 'Contoso',
        slug: 'contoso',
        adminEmail: 'admin@contoso.test',
        adminFullName: 'Admin',
      },
    );
  });

  it('an unknown organization is still a 404', async () => {
    fx.stubs.platform.getOrganization.mockReturnValue(
      throwError(() =>
        grpcError(GrpcStatus.NOT_FOUND, 'No workspace with that id'),
      ),
    );

    const response = await superAdmin().get(
      `${API}/platform/organizations/${organizationId}`,
    );

    // The service's sentence, through the gateway's "!".
    expect(response.status).toBe(404);
    expect(response.body.error).toBe('No workspace with that id!');
  });
});
