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
  const ROUTES: readonly (readonly [string, boolean, string])[] = [
    ['/audit-logs', false, 'action'],
    ['/platform/audit-logs', true, 'action'],
    ['/platform/roles', true, 'userAssigned'],
    ['/feedback', false, 'rating'],
    ['/documents', false, 'title'],
    ['/documents/flags', false, 'detectedAt'],
    ['/ingestion-jobs', false, 'status'],
    ['/knowledge/articles', false, 'title'],
    [`/tickets/${TICKET}/messages`, false, 'createdAt'],
    [`/chat/conversations/${TICKET}/messages`, false, 'createdAt'],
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
    async (route, platform) => {
      const res = await agentFor(platform).get(
        `${API}${route}?sortBy=passwordHash`,
      );

      expect([route, res.status]).toEqual([route, 400]);
      expect(JSON.stringify(res.body)).toContain(
        'sortBy must be one of the following values',
      );
    },
  );

  it.each(ROUTES)(
    '%s: a column its own allowlist holds passes validation',
    async (route, platform, column) => {
      const res = await agentFor(platform).get(
        `${API}${route}?sortBy=${column}`,
      );

      expect([route, JSON.stringify(res.body)]).not.toEqual([
        route,
        expect.stringContaining('sortBy must be one of'),
      ]);
    },
  );
});
