import { AuditAction } from '@synapsedesk/contracts';
import {
  AuditAction as ProtoAuditAction,
  AuditResourceType as ProtoAuditResourceType,
} from '@synapsedesk/grpc-proto';
import { of, throwError } from 'rxjs';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { faker } from '@faker-js/faker';
import {
  API,
  E2eFixture,
  anonymousAgent,
  authenticatedAgent,
  bootstrapE2eTest,
  flushTestRedis,
} from '../utils';
import { grpcError, timestamp, wirePage } from '../fixtures/wire';

/**
 * The audit trail at the HTTP boundary.
 *
 * Two things are under test and neither is a filter: that the PLATFORM view is
 * a different path with a different guard rather than a query flag, and that a
 * row whose metadata cannot be parsed does not take the whole page down.
 */
describe('Audit logs at the HTTP boundary (e2e)', () => {
  let fx: E2eFixture;

  beforeAll(async () => {
    await flushTestRedis();
    fx = await bootstrapE2eTest();
  });

  beforeEach(async () => {
    await flushTestRedis();
    jest.clearAllMocks();
  });

  afterAll(() => fx.close());

  const wireLog = (overrides: Record<string, unknown> = {}) => ({
    id: faker.string.uuid(),
    organizationId: faker.string.uuid(),
    userId: faker.string.uuid(),
    action: ProtoAuditAction.AUDIT_ACTION_USER_CREATED,
    resourceType: ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_USER,
    resourceId: faker.string.uuid(),
    ipAddress: '10.0.0.1', // NOSONAR
    userAgent: 'jest',
    metadata: '{}',
    createdAt: timestamp(),
    ...overrides,
  });

  describe('GET /audit-logs', () => {
    it('1. requires audit.read', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['ticket.read.all'],
      }).get(`${API}/audit-logs`);

      expect(res.status).toBe(403);
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('2. lists for an auditor', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({ items: [wireLog()], meta: wirePage([]).meta }),
      );
      // Names are row 2b's; here they only have to answer.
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

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs`);

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
    });

    it('2b. names who acted and what was acted on, through the tenant-scoped read', async () => {
      const actor = faker.string.uuid();
      const department = faker.string.uuid();
      const invitation = faker.string.uuid();
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [
            wireLog({
              userId: actor,
              resourceType:
                ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_DEPARTMENT,
              resourceId: department,
            }),
            wireLog({
              userId: actor,
              resourceType:
                ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_INVITATION,
              resourceId: invitation,
            }),
            wireLog({
              userId: undefined,
              resourceType: ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_EXPORT,
              resourceId: faker.string.uuid(),
            }),
          ],
          meta: wirePage([]).meta,
        }),
      );
      fx.stubs.organization.resolveTenantAuditNames.mockReturnValue(
        of({
          users: { [actor]: 'Dana Admin' },
          departments: { [department]: 'Billing' },
          roles: {},
          invitations: { [invitation]: 'new@example.test' },
          organizations: {},
          plans: {},
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs`);

      expect(res.status).toBe(200);
      expect(
        res.body.data.items.map(
          (entry: { actorName: string; resourceName: string }) => [
            entry.actorName,
            entry.resourceName,
          ],
        ),
      ).toEqual([
        ['Dana Admin', 'Billing'],
        ['Dana Admin', 'new@example.test'],
        [null, null],
      ]);
      expect(
        fx.stubs.organization.resolveTenantAuditNames.mock.calls[0][0],
      ).toEqual({
        userIds: [actor],
        departmentIds: [department],
        roleIds: [],
        invitationIds: [invitation],
        organizationIds: [],
        planIds: [],
      });
    });

    it('**a `from` or `to` that isn’t a date is refused**, before any call', async () => {
      for (const query of ['from=garbage', 'to=2026-13-45']) {
        const res = await authenticatedAgent(fx.app, {
          permissionCodes: ['audit.read'],
        }).get(`${API}/audit-logs?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/must be a date or a date-time/);
      }
    });

    it('3. REJECTS a platformScope query param outright', async () => {
      // The scope is part of the PATH, not a parameter, so `platformScope` is
      // simply not a field this DTO has — and `forbidNonWhitelisted` turns that
      // into a 400 rather than a silently ignored parameter.
      //
      // Refusing beats ignoring here. A caller who added the flag believed it
      // would do something; answering 200 with tenant rows would let them think
      // they were reading the platform trail and finding it empty.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs?platformScope=true`);

      expect(res.status).toBe(400);
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('3b. **REJECTS `searchTerm` — it used to be accepted and ignored**', async () => {
      // known-gaps #6, and the same argument as test 3 one row down.
      // `ListAuditLogsQueryDto` extended `SearchPaginationDto`, so `searchTerm`
      // was on the wire and in Swagger, and audit-service never filtered on it:
      // a caller narrowing the trail got the whole page back and read it as
      // "nothing else matched". `action` and `resourceType` are exact filters
      // from an allowlist; there is no free-text column to search.
      //
      // The DTO now extends `PaginationDto`, so `forbidNonWhitelisted` answers
      // 400 naming the property. Part of the pre-client clearing — see
      // `PaginationDto`.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs?searchTerm=refund`);

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('searchTerm');
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('4. sends platformScope FALSE from the tenant route', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({ items: [], meta: wirePage([]).meta }),
      );

      await authenticatedAgent(fx.app, { permissionCodes: ['audit.read'] }).get(
        `${API}/audit-logs`,
      );

      const [request] = fx.stubs.audit.listAuditLogs.mock.calls[0];
      expect(request.platformScope).toBe(false);
    });

    it('5. PARSES metadata back into an object', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [
            wireLog({
              metadata: JSON.stringify({
                before: { status: 'OPEN' },
                after: { status: 'CLOSED' },
              }),
            }),
          ],
          meta: wirePage([]).meta,
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs`);

      expect(res.body.data.items[0].metadata).toEqual({
        before: { status: 'OPEN' },
        after: { status: 'CLOSED' },
      });
    });

    it('6. survives UNPARSEABLE metadata rather than 500ing the page', async () => {
      // The trail is what somebody reaches for when something has already gone
      // wrong. Failing the whole page because one row's diff is malformed takes
      // the tool away exactly when it is needed — and the rest of that row is
      // still perfectly readable.
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [wireLog({ metadata: '{not json' }), wireLog()],
          meta: wirePage([]).meta,
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs`);

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(2);
      expect(res.body.data.items[0].metadata).toEqual({});
    });

    it('7. renders a PLATFORM row’s absent organizationId as null', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [wireLog({ organizationId: undefined, userId: undefined })],
          meta: wirePage([]).meta,
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs`);

      expect(res.body.data.items[0]).toHaveProperty('organizationId', null);
      expect(res.body.data.items[0]).toHaveProperty('userId', null);
    });

    it('8. forwards ABSENT filters as UNSPECIFIED and empty strings', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({ items: [], meta: wirePage([]).meta }),
      );

      await authenticatedAgent(fx.app, { permissionCodes: ['audit.read'] }).get(
        `${API}/audit-logs`,
      );

      const [request] = fx.stubs.audit.listAuditLogs.mock.calls[0];
      // The enumerated filter goes as proto3's zero value, which is what the
      // empty string used to stand in for. `userId` is a uuid, not a
      // vocabulary, so it stays a string.
      expect(request.action).toBe(ProtoAuditAction.AUDIT_ACTION_UNSPECIFIED);
      expect(request.userId).toBe('');
    });

    it('9. **REJECTS an unknown action rather than dropping the filter**', async () => {
      // **This test used to assert the opposite**, and the reasoning behind it
      // was sound while `action` was a wire `string`: an unknown value reached
      // an equality filter and matched nothing, so forwarding it was honest and
      // a gateway enum would have 400'd a genuine event.
      //
      // The field is a proto enum now, so an unrecognized name converts to
      // UNSPECIFIED — and UNSPECIFIED means NO FILTER. Forwarding it would turn
      // `?action=SOME_FUTURE_ACTION` into "return everything", and a caller
      // reading that page as "these are the SOME_FUTURE_ACTION events" is a
      // wrong answer rather than an empty one.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs?action=SOME_FUTURE_ACTION`);

      expect(res.status).toBe(400);
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('10. REJECTS a non-UUID userId filter', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs?userId=not-a-uuid`);

      expect(res.status).toBe(400);
    });
  });

  describe('GET /audit-logs/actions', () => {
    it('1. does not collide with a future :id route', async () => {
      fx.stubs.audit.listAuditActions.mockReturnValue(
        of({ actions: [ProtoAuditAction.AUDIT_ACTION_USER_CREATED] }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      }).get(`${API}/audit-logs/actions`);

      expect(res.status).toBe(200);
      // The gateway converts back to NAMES for the client — the REST body
      // must never carry the wire's integers.
      expect(res.body.data).toEqual({ actions: [AuditAction.USER_CREATED] });
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('2. requires audit.read', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/audit-logs/actions`);

      expect(res.status).toBe(403);
    });
  });

  describe('GET /platform/audit-logs', () => {
    it('1. is REFUSED to a tenant admin, however permissioned', async () => {
      // A separate guard, not a permission — `audit.read` in a tenant cannot
      // reach the platform trail no matter what else is granted alongside it.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read', 'analytics.read'],
      }).get(`${API}/platform/audit-logs`);

      expect(res.status).toBe(403);
      expect(fx.stubs.audit.listAuditLogs).not.toHaveBeenCalled();
    });

    it('2. sends platformScope true for a Super Admin', async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [wireLog({ organizationId: undefined })],
          meta: wirePage([]).meta,
        }),
      );
      fx.stubs.platform.resolveAuditNames.mockReturnValue(
        of({ users: {}, organizations: {}, plans: {} }),
      );

      const res = await authenticatedAgent(fx.app, {
        isSuperAdmin: true,
        organizationId: null,
      }).get(`${API}/platform/audit-logs`);

      expect(res.status).toBe(200);
      const [request] = fx.stubs.audit.listAuditLogs.mock.calls[0];
      expect(request.platformScope).toBe(true);
    });

    it('2b. names who acted and the organization or plan acted on', async () => {
      const actor = faker.string.uuid();
      const organization = faker.string.uuid();
      const plan = faker.string.uuid();
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [
            wireLog({
              organizationId: undefined,
              userId: actor,
              action:
                ProtoAuditAction.AUDIT_ACTION_PLATFORM_ORGANIZATION_STATUS_CHANGED,
              resourceType:
                ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_ORGANIZATION,
              resourceId: organization,
            }),
            wireLog({
              organizationId: undefined,
              userId: actor,
              action: ProtoAuditAction.AUDIT_ACTION_PLATFORM_PLAN_APPLIED,
              resourceType:
                ProtoAuditResourceType.AUDIT_RESOURCE_TYPE_SUBSCRIPTION_PLAN,
              resourceId: plan,
            }),
          ],
          meta: wirePage([]).meta,
        }),
      );
      fx.stubs.platform.resolveAuditNames.mockReturnValue(
        of({
          users: { [actor]: 'Platform Admin' },
          organizations: { [organization]: 'Northwind Health' },
          plans: { [plan]: 'Pro' },
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        isSuperAdmin: true,
        organizationId: null,
      }).get(`${API}/platform/audit-logs`);

      expect(res.status).toBe(200);
      expect(
        res.body.data.items.map(
          (entry: { actorName: string; resourceName: string }) => [
            entry.actorName,
            entry.resourceName,
          ],
        ),
      ).toEqual([
        ['Platform Admin', 'Northwind Health'],
        ['Platform Admin', 'Pro'],
      ]);
      expect(fx.stubs.platform.resolveAuditNames.mock.calls[0][0]).toEqual({
        userIds: [actor],
        organizationIds: [organization],
        planIds: [plan],
      });
    });

    it("2c. names that can't be read are null, and the trail still reads", async () => {
      fx.stubs.audit.listAuditLogs.mockReturnValue(
        of({
          items: [wireLog({ organizationId: undefined })],
          meta: wirePage([]).meta,
        }),
      );
      fx.stubs.platform.resolveAuditNames.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
      );

      const res = await authenticatedAgent(fx.app, {
        isSuperAdmin: true,
        organizationId: null,
      }).get(`${API}/platform/audit-logs`);

      expect(res.status).toBe(200);
      expect(res.body.data.items[0]).toMatchObject({
        actorName: null,
        resourceName: null,
      });
    });

    it('3. exposes the actions list under the platform scope too', async () => {
      fx.stubs.audit.listAuditActions.mockReturnValue(
        // `PLATFORM_ORGANIZATION_SUSPENDED` was never a member; the status
        // change is recorded as PLATFORM_ORGANIZATION_STATUS_CHANGED.
        of({
          actions: [
            ProtoAuditAction.AUDIT_ACTION_PLATFORM_ORGANIZATION_STATUS_CHANGED,
          ],
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        isSuperAdmin: true,
        organizationId: null,
      }).get(`${API}/platform/audit-logs/actions`);

      expect(res.status).toBe(200);
      const [request] = fx.stubs.audit.listAuditActions.mock.calls[0];
      expect(request.platformScope).toBe(true);
    });
  });

  describe('the surface is READ ONLY', () => {
    it('1. exposes no write verb on /audit-logs', async () => {
      // The absence, asserted at the boundary. There is no `CreateAuditLog`
      // message in the proto either — a trail anybody can write to is a trail
      // nobody can rely on.
      const client = authenticatedAgent(fx.app, {
        permissionCodes: ['audit.read'],
      });

      expect((await client.post(`${API}/audit-logs`).send({})).status).toBe(
        404,
      );
      expect((await client.patch(`${API}/audit-logs`).send({})).status).toBe(
        404,
      );
      expect((await client.delete(`${API}/audit-logs`)).status).toBe(404);
    });

    it('2. refuses an ANONYMOUS caller', async () => {
      const res = await anonymousAgent(fx.app).get(`${API}/audit-logs`);

      expect(res.status).toBe(401);
    });
  });
});
