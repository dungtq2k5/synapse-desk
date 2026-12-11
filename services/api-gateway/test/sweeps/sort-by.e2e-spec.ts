import { of } from 'rxjs';
import { OrgStatus, PERMISSION_CODES } from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import {
  API,
  E2eFixture,
  authenticatedAgent,
  bootstrapE2eTest,
  flushTestRedis,
  superAdminAgent,
} from '../utils';
import type { GrpcStubs } from '../utils/grpc-stub';
import { wirePage } from '../fixtures/wire';

/**
 * Every list route with a sortable allowlist refuses an unknown `sortBy` at
 * the gateway, with the ValidationPipe's 400, before any gRPC call: the nine
 * routes whose `sortBy` was a bare string until the allowlists moved here,
 * and `GET /platform/roles`, which validated against the users' list.
 */
describe('sortBy is refused at the edge on every list route', () => {
  let fx: E2eFixture;

  const TICKET = '11111111-1111-4111-8111-111111111111';

  /**
   * Route, whether it is the platform's (a Super Admin's), and one column its
   * allowlist accepts.
   */
  /** A route, whether it is the platform's, a column it sorts by, and the call behind it. */
  const ROUTES: readonly (readonly [
    string,
    boolean,
    string,
    (stubs: GrpcStubs) => jest.Mock,
  ])[] = [
    ['/audit-logs', false, 'action', (s) => s.audit.listAuditLogs],
    ['/platform/audit-logs', true, 'action', (s) => s.audit.listAuditLogs],
    [
      '/platform/roles',
      true,
      'userAssigned',
      (s) => s.platform.listGlobalRoles,
    ],
    ['/feedback', false, 'rating', (s) => s.feedback.listFeedback],
    ['/documents', false, 'title', (s) => s.document.listDocuments],
    [
      '/documents/flags',
      false,
      'detectedAt',
      (s) => s.document.listDocumentFlags,
    ],
    ['/ingestion-jobs', false, 'status', (s) => s.document.listIngestionJobs],
    [
      '/knowledge/articles',
      false,
      'title',
      (s) => s.document.listKnowledgeArticles,
    ],
    [
      `/tickets/${TICKET}/messages`,
      false,
      'createdAt',
      (s) => s.message.listMessages,
    ],
    [
      `/chat/conversations/${TICKET}/messages`,
      false,
      'createdAt',
      (s) => s.message.listMessages,
    ],
  ];

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  beforeEach(async () => {
    await flushTestRedis();
    jest.clearAllMocks();
    fx.stubs.organization.getOrganizationStatus.mockReturnValue(
      of({ status: toProtoOrgStatus(OrgStatus.ACTIVE), deleted: false }),
    );
    // The audit lists also name who acted; they only have to answer here.
    fx.stubs.organization.resolveTenantAuditNames.mockReturnValue(
      of({
        users: {},
        departments: {},
        roles: {},
        invitations: {},
        organizations: {},
        plans: {},
      }),
    );
    fx.stubs.platform.resolveAuditNames.mockReturnValue(
      of({ users: {}, organizations: {}, plans: {} }),
    );
  });

  afterAll(async () => {
    await fx.close();
  });

  const agentFor = (platform: boolean) =>
    platform
      ? superAdminAgent(fx.app)
      : authenticatedAgent(fx.app, { permissionCodes: [...PERMISSION_CODES] });

  it.each(ROUTES)(
    '%s: an unknown sortBy is a 400 naming the allowed values',
    async (route, platform, ...[, call]) => {
      const res = await agentFor(platform).get(
        `${API}${route}?sortBy=passwordHash`,
      );

      expect([route, res.status]).toEqual([route, 400]);
      expect(JSON.stringify(res.body)).toContain(
        'sortBy must be one of the following values',
      );
      // Refused at the edge: the service never sees it.
      expect(call(fx.stubs)).not.toHaveBeenCalled();
    },
  );

  it.each(ROUTES)(
    '**%s: a column its own allowlist holds is served**, and reaches the service',
    async (route, platform, column, call) => {
      call(fx.stubs).mockReturnValue(of(wirePage([])));

      const res = await agentFor(platform).get(
        `${API}${route}?sortBy=${column}`,
      );

      expect([route, res.status]).toEqual([route, 200]);
      expect(JSON.stringify(call(fx.stubs).mock.calls[0]?.[0])).toContain(
        `"${column}"`,
      );
    },
  );
});
