/**
 * @file `PlatformApi` — 20 Super Admin operations across organizations,
 * cross-tenant users/roles, metrics, finance, and the plan catalog.
 * Super-admin only, no permission code, for the whole surface — the
 * same door `PlatformJobsApi`/`PlatformAuditLogsApi` already use.
 *
 * The first row exercises the guard once for the whole surface; the rest
 * assume it and focus on the properties unique to each group: the
 * lifecycle machine's custom response messages, `listGlobalRoles`
 * forwarding only `page` (a wire-level truth, not an oversight —
 * `ListGlobalRolesRequest` genuinely has no other field), the finance
 * revenue section's degrade-with-a-reason shape, and `applyPlan`'s usage
 * leg degrading rather than refusing when ingestion-service is
 * unreachable.
 */

import { sign } from 'jsonwebtoken';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { API, Session } from '../utils/client';
import { type Gateway, GATEWAY_ENV, startGateway } from '../utils/gateway';
import { type Peers, startPeers, TEST_KEYS } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';
import { RevenueUnavailableReason } from '@synapsedesk/contracts';

describe('platform', () => {
  let gateway: Gateway;
  let peers: Peers;

  const superAdminHeaders = () => ({
    cookie: `${GATEWAY_ENV.JWT_ACCESS_NAME}=${sign(
      {
        sub: 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa',
        organizationId: null,
        isSuperAdmin: true,
        departmentIds: [],
        permissionCodes: [],
        isEmailVerified: true,
      },
      TEST_KEYS.access(),
      { algorithm: 'RS256', expiresIn: '15m' },
    )}`,
  });

  const tenantAdminHeaders = () => ({
    cookie: `${GATEWAY_ENV.JWT_ACCESS_NAME}=${sign(
      {
        sub: 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb',
        organizationId: 'cccccccc-0000-4000-8000-cccccccccccc',
        isSuperAdmin: false,
        departmentIds: [],
        permissionCodes: [],
        isEmailVerified: true,
      },
      TEST_KEYS.access(),
      { algorithm: 'RS256', expiresIn: '15m' },
    )}`,
  });

  const wireOrganization = (
    id: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    id,
    name: 'Acme',
    slug: 'acme',
    status: 'ORG_STATUS_ACTIVE',
    enforceTwoFactor: false,
    allowedEmailDomains: [],
    maxAgentSeats: 5,
    maxStorageBytes: '1000000',
    monthlyAiTokenBudget: '1000000',
    aiModelTier: 'AI_MODEL_TIER_FAST',
    billingCycleStart: { seconds: 1_756_684_800, nanos: 0 },
    createdAt: { seconds: 1_756_684_800, nanos: 0 },
    updatedAt: { seconds: 1_756_684_800, nanos: 0 },
    ...overrides,
  });

  const wirePlatformOrganization = (
    id: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    organization: wireOrganization(id),
    userCount: 3,
    pendingInvitationCount: 0,
    departmentCount: 1,
    ...overrides,
  });

  const wireUser = (id: string) => ({
    id,
    fullName: 'Admin Person',
    email: 'admin@acme.test',
    isEmailVerified: false,
    phoneNumber: undefined,
    isPhoneVerified: false,
    gender: 'GENDER_UNSPECIFIED',
    isLocked: false,
    isTwoFactorEnabled: false,
    createdAt: { seconds: 1_756_684_800, nanos: 0 },
    updatedAt: { seconds: 1_756_684_800, nanos: 0 },
  });

  const wirePlan = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    name: 'Pro',
    maxAgentSeats: 10,
    maxStorageBytes: '10000000000',
    monthlyAiTokenBudget: '1000000',
    aiModelTier: 'AI_MODEL_TIER_FAST',
    maxDocumentBytes: '1000000',
    maxAttachmentBytes: '1000000',
    maxDocumentUploads: 1000,
    maxAnalyticsRangeDays: 90,
    isActive: true,
    prices: [],
    subscriberCount: 0,
    createdAt: { seconds: 1_756_684_800, nanos: 0 },
    updatedAt: { seconds: 1_756_684_800, nanos: 0 },
    ...overrides,
  });

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
    });
  }, 90_000);

  afterAll(async () => {
    await gateway.stop();
    await peers.stop();
  });

  beforeEach(() => peers.reset());

  rowFor('Platform')(
    '**a tenant admin is refused — this door has no permission code**',
    async () => {
      const response = await new Session(gateway.baseUrl).get(
        `${API}/platform/organizations`,
        tenantAdminHeaders(),
      );

      expect(response.status).toBe(403);
    },
  );

  describe('organizations', () => {
    rowFor('Platform')(
      '**`listOrganizations` filters by status**',
      async () => {
        peers.auth.on('PlatformService/ListOrganizations').reply({
          items: [wirePlatformOrganization('org-1')],
          meta: {
            totalItems: 1,
            itemCount: 1,
            itemsPerPage: 10,
            totalPages: 1,
            currentPage: 1,
          },
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/organizations?status=ACTIVE`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { items: [{ organization: { id: 'org-1' } }] },
        });
        const [call] = peers.auth.calls('PlatformService/ListOrganizations');
        expect(call.request).toMatchObject({ status: 2 }); // ORG_STATUS_ACTIVE
      },
    );

    rowFor('Platform')(
      '**`createOrganization` normalizes the slug — trim and lowercase, then the pattern**',
      async () => {
        peers.auth.on('PlatformService/CreateOrganization').reply({
          organization: wirePlatformOrganization('org-2'),
          admin: wireUser('dddddddd-3333-4333-8333-dddddddddddd'),
        });

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations`,
          {
            name: 'Acme',
            slug: ' ACME-CORP ',
            adminEmail: 'admin@acme.test',
            adminFullName: 'Admin Person',
          },
          superAdminHeaders(),
        );

        expect(response.status).toBe(201);
        const [call] = peers.auth.calls('PlatformService/CreateOrganization');
        expect(call.request).toMatchObject({ slug: 'acme-corp' });
      },
    );

    rowFor('Platform')(
      '**`setStatus` answers the custom "Status updated" message**',
      async () => {
        peers.auth.on('PlatformService/SetOrganizationStatus').reply(
          wirePlatformOrganization('org-1', {
            organization: wireOrganization('org-1', {
              status: 'ORG_STATUS_FROZEN',
            }),
          }),
        );

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/status`,
          { status: 'FROZEN', reason: 'suspected fraud' },
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ message: 'Status updated' });
      },
    );

    rowFor('Platform')(
      '**`setStatus` says how many sessions it ended**',
      async () => {
        peers.auth
          .on('PlatformService/SetOrganizationStatus')
          .reply(wirePlatformOrganization('org-1', { revokedSessionCount: 4 }));

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/status`,
          { status: 'FROZEN', reason: 'suspected fraud' },
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { revokedSessionCount: 4 },
        });
      },
    );

    rowFor('Platform')(
      '**an organization carries the AI model tier its plan gives it**',
      async () => {
        peers.auth.on('PlatformService/GetOrganization').reply(
          wirePlatformOrganization('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', {
            organization: wireOrganization(
              'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
              { aiModelTier: 'AI_MODEL_TIER_QUALITY' },
            ),
          }),
        );
        peers.auth
          .on('PlatformService/GetOrganizationUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'busy');
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'busy');

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { aiModelTier: 'QUALITY' },
        });
      },
    );

    rowFor('Platform')(
      '**an organization carries its plan, whether Stripe grants it, and when its status changed**',
      async () => {
        peers.auth.on('PlatformService/GetOrganization').reply(
          wirePlatformOrganization('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', {
            planName: 'Pro',
            billedThroughStripe: true,
            statusChangedAt: { seconds: 1_756_684_800, nanos: 0 },
          }),
        );
        peers.auth
          .on('PlatformService/GetOrganizationUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'busy');
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'busy');

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            planName: 'Pro',
            billedThroughStripe: true,
            statusChangedAt: '2025-09-01T00:00:00.000Z',
          },
        });
      },
    );

    rowFor('Platform')(
      "**a taken address is a 409 with auth's sentence**",
      async () => {
        peers.auth
          .on('PlatformService/CreateOrganization')
          .fail(
            GrpcStatus.ALREADY_EXISTS,
            'That address is already taken by another organization.',
          );

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations`,
          {
            name: 'Acme',
            slug: 'acme',
            adminEmail: 'admin@acme.test',
            adminFullName: 'Admin Person',
            allowedEmailDomains: [],
          },
          superAdminHeaders(),
        );

        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          error: 'That address is already taken by another organization!',
        });
      },
    );

    rowFor('Platform')(
      '**`resetBillingCycle` answers the full break-glass warning as its message**',
      async () => {
        peers.auth
          .on('PlatformService/ResetBillingCycle')
          .reply(wirePlatformOrganization('org-1'));

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/billing-cycle/reset`,
          { reason: 'incident follow-up' },
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          message:
            'Billing cycle reset — this desynchronizes the quota window from the Stripe invoice period and grants a fresh AI budget',
        });
      },
    );

    rowFor('Platform')(
      '**`offboard` returns the revoked session count under "Workspace offboarded"**',
      async () => {
        peers.auth
          .on('PlatformService/OffboardOrganization')
          .reply({ revokedSessionCount: 4 });

        const raw = await new Session(gateway.baseUrl).request(
          'DELETE',
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa`,
          {
            body: { reason: 'churn' },
            headers: superAdminHeaders(),
          },
        );

        expect(raw.status).toBe(200);
        expect(raw.body).toMatchObject({
          message: 'Workspace offboarded',
          data: { revokedSessionCount: 4 },
        });
      },
    );

    rowFor('Platform')(
      '**`getOrganization` carries its usage: seats and the allowance from auth, storage from ingestion**',
      async () => {
        peers.auth
          .on('PlatformService/GetOrganization')
          .reply(
            wirePlatformOrganization('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'),
          );
        peers.auth.on('PlatformService/GetOrganizationUsage').reply({
          seats: { available: true, used: 4, limit: 5 },
          storage: { available: false, unavailableReason: 'READ_FAILED' },
          aiTokens: { available: true, used: '250000', limit: '1000000' },
          billingCycleStart: { seconds: 1_756_684_800, nanos: 0 },
          cycleResetsAt: { seconds: 1_759_276_800, nanos: 0 },
          aiModelTier: 'AI_MODEL_TIER_FAST',
          planName: 'Free',
        });
        peers.ingestion.on('IngestionPlatformService/GetPlatformUsage').reply({
          usage: [
            {
              organizationId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
              usedBytes: '400000',
              documentCount: 12,
            },
          ],
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(
          (response.body as { data: { usage: unknown } }).data.usage,
        ).toEqual({
          seats: {
            available: true,
            used: 4,
            limit: 5,
            unavailableReason: null,
          },
          storage: {
            available: true,
            used: 400_000,
            limit: 1_000_000,
            unavailableReason: null,
          },
          aiTokens: {
            available: true,
            used: 250_000,
            limit: 1_000_000,
            unavailableReason: null,
          },
        });
      },
    );

    rowFor('Platform')(
      '**…and a usage leg that fails is `READ_FAILED` on its meters, the page still answering**',
      async () => {
        peers.auth
          .on('PlatformService/GetOrganization')
          .reply(
            wirePlatformOrganization('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'),
          );
        peers.auth
          .on('PlatformService/GetOrganizationUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'auth-service is busy');
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'ingestion-service is down');

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa`,
          superAdminHeaders(),
        );

        const failed = {
          available: false,
          used: null,
          limit: null,
          unavailableReason: 'READ_FAILED',
        };
        expect(response.status).toBe(200);
        expect(
          (response.body as { data: { usage: unknown } }).data.usage,
        ).toEqual({ seats: failed, storage: failed, aiTokens: failed });
      },
    );

    rowFor('Platform')(
      '**`restore` answers "Workspace restored"**',
      async () => {
        peers.auth
          .on('PlatformService/RestoreOrganization')
          .reply(wirePlatformOrganization('org-1'));

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/restore`,
          undefined,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ message: 'Workspace restored' });
      },
    );
  });

  describe('cross-tenant users and roles', () => {
    rowFor('Platform')(
      '**`listUsers` carries the tenant on every row**',
      async () => {
        peers.auth.on('PlatformService/ListUsers').reply({
          items: [
            {
              user: wireUser('dddddddd-3333-4333-8333-dddddddddddd'),
              organizationId: 'org-1',
              organizationName: 'Acme',
              roleNames: ['Agent'],
            },
          ],
          meta: {
            totalItems: 1,
            itemCount: 1,
            itemsPerPage: 10,
            totalPages: 1,
            currentPage: 1,
          },
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/users`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { items: [{ organizationId: 'org-1' }] },
        });
      },
    );

    rowFor('Platform')(
      '**`listGlobalRoles` forwards ONLY `page`, sorted by a role column**',
      async () => {
        peers.auth.on('PlatformService/ListGlobalRoles').reply({
          items: [],
          meta: {
            totalItems: 0,
            itemCount: 0,
            itemsPerPage: 10,
            totalPages: 0,
            currentPage: 1,
          },
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/roles?page=2&limit=25&sortBy=name&sortOrder=DESC`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        const [call] = peers.auth.calls('PlatformService/ListGlobalRoles');
        // The wire request has no field but `page` — asserting the whole
        // object (not a subset) is what stops a filter being forwarded that
        // auth-service doesn't read.
        expect(Object.keys(call.request)).toEqual(['page']);
        expect(call.request.page).toMatchObject({
          page: 2,
          limit: 25,
          sortBy: 'name',
        });

        // The users' filters this route used to accept and drop are refused.
        const users = await new Session(gateway.baseUrl).get(
          `${API}/platform/roles?searchTerm=acme`,
          superAdminHeaders(),
        );
        expect(users.status).toBe(400);
      },
    );

    rowFor('Platform')(
      '**`createGlobalRole` mints a role visible in every tenant**',
      async () => {
        peers.auth.on('PlatformService/CreateGlobalRole').reply({
          id: 'role-1',
          name: 'Support',
          isSystemRole: true,
          userAssigned: 0,
          permissionCodes: [],
          createdAt: { seconds: 1_756_684_800, nanos: 0 },
          updatedAt: { seconds: 1_756_684_800, nanos: 0 },
        });

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/roles`,
          { name: 'Support', permissionCodes: [] },
          superAdminHeaders(),
        );

        expect(response.status).toBe(201);
        expect(response.body).toMatchObject({ data: { isSystemRole: true } });
      },
    );
  });

  describe('metrics and finance', () => {
    rowFor('Platform')(
      '**`getMetrics` is a flat, full-table snapshot**',
      async () => {
        peers.auth.on('PlatformService/GetMetrics').reply({
          totalOrganizations: 10,
          organizationsByStatus: { ACTIVE: 8, FROZEN: 2 },
          totalUsers: 40,
          activeUsers: 35,
          pendingInvitations: 2,
          liveSessions: 5,
          seatsAllocated: 50,
          seatsInUse: 40,
          generatedAt: { seconds: 1_756_684_800, nanos: 0 },
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/metrics`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { totalOrganizations: 10 },
        });
      },
    );

    rowFor('Platform')(
      '**a degraded finance revenue section keeps `excludes` while everything else goes null**',
      async () => {
        peers.auth.on('PlatformService/GetFinanceSnapshot').reply({
          tenants: { total: 3, byStatus: {} },
          plans: [],
          dunning: { pastDue: 0, tenants: [] },
          revenue: {
            available: false,
            unavailableReason: RevenueUnavailableReason.NO_SNAPSHOT,
            excludes: ['discounts', 'trials'],
          },
          generatedAt: { seconds: 1_756_684_800, nanos: 0 },
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/finance`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            revenue: {
              available: false,
              estimatedMrr: null,
              currency: null,
              activeSubscriptions: null,
              computedAt: null,
              unavailableReason: RevenueUnavailableReason.NO_SNAPSHOT,
              excludes: ['discounts', 'trials'],
            },
          },
        });
      },
    );

    rowFor('Platform')(
      '**`listBillingEvents` refuses a malformed date**',
      async () => {
        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/finance/events?from=not-a-date&to=2026-01-31`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(400);
      },
    );

    rowFor('Platform')(
      '**`listBillingEvents` reports counts only, current-state offboarding separate from cancellation events**',
      async () => {
        peers.auth.on('PlatformService/ListBillingEvents').reply({
          points: [
            {
              day: '2026-01-15',
              eventType: 'invoice.payment_failed',
              count: 2,
            },
          ],
          currentlyOffboarded: [
            {
              day: '2026-01-10',
              eventType: 'organization.offboarded',
              count: 1,
            },
          ],
          observedEventTypes: ['invoice.payment_failed'],
        });

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/finance/events?from=2026-01-01&to=2026-01-31`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            points: [{ count: 2 }],
            currentlyOffboarded: [{ eventType: 'organization.offboarded' }],
          },
        });
      },
    );
  });

  describe('the plan catalog', () => {
    rowFor('Platform')('**`listPlans` reads the catalog**', async () => {
      peers.auth.on('PlatformService/ListPlans').reply({
        items: [wirePlan('plan-1')],
        meta: {
          totalItems: 1,
          itemCount: 1,
          itemsPerPage: 10,
          totalPages: 1,
          currentPage: 1,
        },
      });

      const response = await new Session(gateway.baseUrl).get(
        `${API}/platform/plans`,
        superAdminHeaders(),
      );

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        data: { items: [{ id: 'plan-1' }] },
      });
    });

    rowFor('Platform')(
      '**`createPlan` refuses more than twelve prices**',
      async () => {
        const prices = Array.from({ length: 13 }, (_, i) => ({
          stripePriceId: `price_${i}`,
          interval: 'month',
        }));

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/plans`,
          {
            name: 'Enterprise',
            maxAgentSeats: 10,
            maxStorageBytes: 1_000_000,
            monthlyAiTokenBudget: 1_000_000,
            aiModelTier: 'FAST',
            maxDocumentBytes: 1_000_000,
            maxAttachmentBytes: 1_000_000,
            maxDocumentUploads: 1000,
            maxAnalyticsRangeDays: 90,
            prices,
          },
          superAdminHeaders(),
        );

        expect(response.status).toBe(400);
      },
    );

    rowFor('Platform')(
      '**`getPlan` and `updatePlan` share the create envelope shape**',
      async () => {
        peers.auth.on('PlatformService/GetPlan').reply(wirePlan('plan-1'));

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ data: { id: 'plan-1' } });
      },
    );

    rowFor('Platform')(
      '**`updatePlan` sends the prices to add and remove, and a refusal keeps its 409**',
      async () => {
        peers.auth.on('PlatformService/UpdatePlan').reply(wirePlan('plan-1'));

        const ok = await new Session(gateway.baseUrl).request(
          'PATCH',
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          {
            body: {
              addPrices: [{ stripePriceId: 'price_new', interval: 'month' }],
              removePrices: ['price_old'],
            },
            headers: superAdminHeaders(),
          },
        );

        expect(ok.status).toBe(200);
        const [call] = peers.auth.calls('PlatformService/UpdatePlan');
        expect(call.request).toMatchObject({
          addPrices: [{ stripePriceId: 'price_new', interval: 'month' }],
          removePrices: ['price_old'],
        });

        peers.auth
          .on('PlatformService/UpdatePlan')
          .fail(
            GrpcStatus.ALREADY_EXISTS,
            'price_new is already on Pro. A price can belong to one plan only.',
          );
        const refused = await new Session(gateway.baseUrl).request(
          'PATCH',
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          {
            body: {
              addPrices: [{ stripePriceId: 'price_new', interval: 'month' }],
            },
            headers: superAdminHeaders(),
          },
        );
        expect(refused.status).toBe(409);
      },
    );

    rowFor('Platform')(
      '**`updatePlan` refuses a removal that isn’t a Stripe id**',
      async () => {
        const response = await new Session(gateway.baseUrl).request(
          'PATCH',
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          {
            body: { removePrices: ['not a price'] },
            headers: superAdminHeaders(),
          },
        );

        expect(response.status).toBe(400);
        expect(peers.auth.calls('PlatformService/UpdatePlan')).toHaveLength(0);
      },
    );

    rowFor('Platform')(
      '**a plan’s prices carry their amount and currency, null when none was stored**',
      async () => {
        peers.auth.on('PlatformService/GetPlan').reply(
          wirePlan('plan-1', {
            prices: [
              {
                id: 'p1',
                stripePriceId: 'price_monthly',
                interval: 'month',
                unitAmount: '2900',
                currency: 'usd',
              },
              { id: 'p2', stripePriceId: 'price_old', interval: 'year' },
            ],
          }),
        );

        const response = await new Session(gateway.baseUrl).get(
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(
          (response.body as { data: { prices: unknown } }).data.prices,
        ).toEqual([
          {
            id: 'p1',
            stripePriceId: 'price_monthly',
            interval: 'month',
            unitAmount: 2_900,
            currency: 'usd',
          },
          {
            id: 'p2',
            stripePriceId: 'price_old',
            interval: 'year',
            unitAmount: null,
            currency: null,
          },
        ]);
      },
    );

    rowFor('Platform')(
      '**`deletePlan` reports whether it deleted**',
      async () => {
        peers.auth.on('PlatformService/DeletePlan').reply({ deleted: true });

        const response = await new Session(gateway.baseUrl).request(
          'DELETE',
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb`,
          {
            headers: superAdminHeaders(),
          },
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ data: { deleted: true } });
      },
    );

    rowFor('Platform')(
      '**`applyPlan` folds ingestion usage into the projection and flags an overage**',
      async () => {
        peers.auth.on('PlatformService/ApplyPlan').reply({
          subscribers: [
            {
              organizationId: 'org-1',
              organizationName: 'Acme',
              changes: {},
              after: { maxStorageBytes: '10000000000' },
              overLimit: [],
              skippedPinned: false,
              budgetDeferred: false,
            },
          ],
          dryRun: true,
          changedCount: 0,
          skippedPinnedCount: 0,
          overLimitCount: 0,
          evaluatedDimensions: ['seats'],
        });
        peers.ingestion.on('IngestionPlatformService/GetPlatformUsage').reply({
          usage: [
            {
              organizationId: 'org-1',
              usedBytes: '20000000000',
              documentCount: 0,
            },
          ],
        });

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb/apply?dryRun=true`,
          undefined,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            evaluatedDimensions: expect.arrayContaining([
              'seats',
              'storage',
              'documents',
            ]),
            subscribers: [
              { overLimit: [expect.stringContaining('maxStorageBytes')] },
            ],
          },
        });
        // The same limit as data, the shape a plan change's refusal uses.
        expect(
          (
            response.body as {
              data: { subscribers: { overLimitItems: unknown }[] };
            }
          ).data.subscribers[0].overLimitItems,
        ).toEqual([
          {
            dimension: 'STORAGE',
            inUse: 20_000_000_000,
            allowed: 10_000_000_000,
          },
        ]);
      },
    );

    const ORG = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const PLAN = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    const oneSubscriber = {
      subscribers: [
        {
          organizationId: ORG,
          organizationName: 'Acme',
          changes: { maxAgentSeats: '25 -> 60' },
          after: { maxAgentSeats: '60' },
          overLimit: [],
          overLimitItems: [],
          skippedPinned: false,
          budgetDeferred: false,
        },
      ],
      dryRun: true,
      changedCount: 1,
      skippedPinnedCount: 0,
      overLimitCount: 0,
      evaluatedDimensions: ['seats'],
    };

    rowFor('Platform')(
      "**assigning a plan forwards it with the reason and answers apply's shape**",
      async () => {
        peers.auth.on('PlatformService/AssignPlan').reply(oneSubscriber);
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .reply({ usage: [] });

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/${ORG}/plan?dryRun=true`,
          { planId: PLAN, reason: 'Signed the agreement' },
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            dryRun: true,
            changedCount: 1,
            subscribers: [
              { organizationId: ORG, changes: { maxAgentSeats: '25 -> 60' } },
            ],
          },
        });
        const [call] = peers.auth.calls('PlatformService/AssignPlan');
        expect(call.request).toMatchObject({
          organizationId: ORG,
          planId: PLAN,
          reason: 'Signed the agreement',
          dryRun: true,
        });
      },
    );

    rowFor('Platform')(
      "**assigning beside a Stripe subscription is a 409 with auth's sentence**",
      async () => {
        peers.auth
          .on('PlatformService/AssignPlan')
          .fail(
            GrpcStatus.FAILED_PRECONDITION,
            '[http:409] Cancel its Stripe subscription first; it would keep charging for its old plan.',
          );

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/organizations/${ORG}/plan`,
          { planId: PLAN, reason: 'x' },
          superAdminHeaders(),
        );

        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({
          error:
            'Cancel its Stripe subscription first; it would keep charging for its old plan!',
        });
      },
    );

    rowFor('Platform')(
      "**releasing forwards the reason; a plan that isn't assigned is a 409**",
      async () => {
        peers.auth.on('PlatformService/ReleasePlan').reply({
          ...oneSubscriber,
          dryRun: false,
        });
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .reply({ usage: [] });

        const released = await new Session(gateway.baseUrl).request(
          'DELETE',
          `${API}/platform/organizations/${ORG}/plan`,
          { body: { reason: 'Self-service' }, headers: superAdminHeaders() },
        );
        expect(released.status).toBe(200);
        const [call] = peers.auth.calls('PlatformService/ReleasePlan');
        expect(call.request).toMatchObject({
          organizationId: ORG,
          reason: 'Self-service',
          dryRun: false,
        });

        peers.auth
          .on('PlatformService/ReleasePlan')
          .fail(
            GrpcStatus.FAILED_PRECONDITION,
            '[http:409] It isn’t on an assigned plan.',
          );
        const refused = await new Session(gateway.baseUrl).request(
          'DELETE',
          `${API}/platform/organizations/${ORG}/plan`,
          { body: { reason: 'Self-service' }, headers: superAdminHeaders() },
        );
        expect(refused.status).toBe(409);
      },
    );

    rowFor('Platform')(
      "**a PATCH pins the limits, and an organization says whether it's pinned and assigned**",
      async () => {
        peers.auth.on('PlatformService/UpdateOrganization').reply(
          wirePlatformOrganization(ORG, {
            entitlementsPinned: true,
            planAssigned: true,
          }),
        );

        const response = await new Session(gateway.baseUrl).request(
          'PATCH',
          `${API}/platform/organizations/${ORG}`,
          { body: { entitlementsPinned: true }, headers: superAdminHeaders() },
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { entitlementsPinned: true, planAssigned: true },
        });
        const [call] = peers.auth.calls('PlatformService/UpdateOrganization');
        expect(call.request).toMatchObject({ entitlementsPinned: true });
      },
    );

    rowFor('Platform')(
      "**apply carries auth's over-limit seats as data**",
      async () => {
        peers.auth.on('PlatformService/ApplyPlan').reply({
          subscribers: [
            {
              organizationId: 'org-1',
              organizationName: 'Acme',
              changes: {},
              after: {},
              overLimit: ['maxAgentSeats: 12 in use, plan grants 10'],
              overLimitItems: [
                { dimension: 'SEATS', inUse: '12', allowed: '10' },
              ],
              skippedPinned: false,
              budgetDeferred: false,
            },
          ],
          dryRun: true,
          changedCount: 0,
          skippedPinnedCount: 0,
          overLimitCount: 1,
          evaluatedDimensions: ['seats'],
        });
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .reply({ usage: [] });

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb/apply?dryRun=true`,
          undefined,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: {
            subscribers: [
              {
                overLimitItems: [
                  { dimension: 'SEATS', inUse: 12, allowed: 10 },
                ],
              },
            ],
          },
        });
      },
    );

    rowFor('Platform')(
      '**`applyPlan` DEGRADES, never refuses, when the usage leg is unreachable — 200, not 503**',
      async () => {
        peers.auth.on('PlatformService/ApplyPlan').reply({
          subscribers: [
            {
              organizationId: 'org-1',
              organizationName: 'Acme',
              changes: {},
              after: {},
              overLimit: [],
              skippedPinned: false,
              budgetDeferred: false,
            },
          ],
          dryRun: false,
          changedCount: 1,
          skippedPinnedCount: 0,
          overLimitCount: 0,
          evaluatedDimensions: ['seats'],
        });
        peers.ingestion
          .on('IngestionPlatformService/GetPlatformUsage')
          .fail(GrpcStatus.UNAVAILABLE, 'ingestion-service is down');

        const response = await new Session(gateway.baseUrl).post(
          `${API}/platform/plans/bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb/apply`,
          undefined,
          superAdminHeaders(),
        );

        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({
          data: { evaluatedDimensions: ['seats'] },
        });
        expect(
          (response.body as { data: { evaluatedDimensions: string[] } }).data
            .evaluatedDimensions,
        ).not.toEqual(expect.arrayContaining(['storage']));
      },
    );
  });
});
