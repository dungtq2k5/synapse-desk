/**
 * @file The refusals a client acts on: each {@link RefusalCode} a service sends
 * reaches the envelope as `details`, with its data and its status, and the
 * sentence without the marker that carried them.
 *
 * One row per code, on a route that answers it. That the service sends it is
 * its own suite's to hold.
 */

import { status as GrpcStatus } from '@grpc/grpc-js';
import { sign } from 'jsonwebtoken';
import {
  type PermissionCode,
  RefusalCode,
  type RefusalDetails,
} from '@synapsedesk/contracts';
import { withHttpStatus, withRefusalCode } from '@synapsedesk/core';
import { API, Session } from '../utils/client';
import { type Gateway, GATEWAY_ENV, startGateway } from '../utils/gateway';
import { type Peers, startPeers, TEST_KEYS } from '../utils/peers';
import { rowFor } from '../utils/pending';
import { readRunState } from '../utils/run-state';

const ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const OTHER_ID = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa';

type Route = {
  peer: 'auth' | 'ingestion';
  rpc: string;
  request: [method: string, path: string, body?: object];
  /** Nobody named: a Super Admin. */
  permission?: PermissionCode;
};

const PRESIGN: Route = {
  peer: 'ingestion',
  rpc: 'DocumentService/PresignDocument',
  request: [
    'POST',
    '/documents/presign',
    { contentType: 'application/pdf', sizeBytes: 1024, fileName: 'a.pdf' },
  ],
  permission: 'document.create',
};
const UPDATE_PLAN: Route = {
  peer: 'auth',
  rpc: 'PlatformService/UpdatePlan',
  request: ['PATCH', `/platform/plans/${ID}`, { name: 'Pro' }],
};
const UPDATE_ORGANIZATION: Route = {
  peer: 'auth',
  rpc: 'OrganizationService/UpdateOrganization',
  request: ['PATCH', '/organizations/current', { name: 'Acme' }],
  permission: 'organization.update',
};

const ROWS: readonly [
  RefusalDetails,
  Route,
  code: GrpcStatus,
  http: number,
  marked?: boolean,
][] = [
  [
    { code: RefusalCode.DOCUMENT_STORAGE_FULL },
    PRESIGN,
    GrpcStatus.RESOURCE_EXHAUSTED,
    402,
    true,
  ],
  [
    { code: RefusalCode.DOCUMENT_LIMIT_REACHED },
    PRESIGN,
    GrpcStatus.RESOURCE_EXHAUSTED,
    402,
    true,
  ],
  [
    { code: RefusalCode.DOCUMENT_TOO_LARGE, limitBytes: 5_242_880 },
    PRESIGN,
    GrpcStatus.INVALID_ARGUMENT,
    400,
  ],
  [
    { code: RefusalCode.SLUG_TAKEN },
    UPDATE_ORGANIZATION,
    GrpcStatus.ALREADY_EXISTS,
    409,
  ],
  [
    { code: RefusalCode.DOMAIN_TAKEN },
    UPDATE_ORGANIZATION,
    GrpcStatus.ALREADY_EXISTS,
    409,
  ],
  [
    { code: RefusalCode.STATUS_CHANGE_REFUSED },
    {
      peer: 'auth',
      rpc: 'PlatformService/SetOrganizationStatus',
      request: [
        'POST',
        `/platform/organizations/${ID}/status`,
        { status: 'FROZEN', reason: 'suspected fraud' },
      ],
    },
    GrpcStatus.ABORTED,
    409,
  ],
  [
    { code: RefusalCode.STRIPE_PRICE_UNKNOWN, stripePriceId: 'price_x' },
    UPDATE_PLAN,
    GrpcStatus.INVALID_ARGUMENT,
    400,
  ],
  [
    { code: RefusalCode.STRIPE_PRICE_OTHER_PRODUCT, stripePriceId: 'price_x' },
    UPDATE_PLAN,
    GrpcStatus.INVALID_ARGUMENT,
    400,
  ],
  [
    { code: RefusalCode.STRIPE_PRICE_IN_USE, stripePriceId: 'price_x' },
    UPDATE_PLAN,
    GrpcStatus.ALREADY_EXISTS,
    409,
  ],
  [
    {
      code: RefusalCode.PERMISSION_NOT_HELD,
      permissions: ['organization.delete'],
    },
    {
      peer: 'auth',
      rpc: 'RoleService/SetRolePermissions',
      request: [
        'PUT',
        `/roles/${ID}/permissions`,
        { permissionCodes: ['organization.delete'] },
      ],
      permission: 'role.permission.assign',
    },
    GrpcStatus.PERMISSION_DENIED,
    403,
  ],
  [
    { code: RefusalCode.LAST_ORG_ADMIN },
    {
      peer: 'auth',
      rpc: 'UserService/DeleteUser',
      request: ['DELETE', `/users/${ID}`],
      permission: 'user.delete',
    },
    GrpcStatus.ABORTED,
    409,
  ],
  [
    { code: RefusalCode.DEPARTMENT_HAS_MEMBERS, memberCount: 3 },
    {
      peer: 'auth',
      rpc: 'DepartmentService/DeleteDepartment',
      request: ['DELETE', `/departments/${ID}`],
      permission: 'department.delete',
    },
    GrpcStatus.ABORTED,
    409,
  ],
  [
    { code: RefusalCode.PRIMARY_DEPARTMENT },
    {
      peer: 'auth',
      rpc: 'DepartmentService/RemoveDepartmentMember',
      request: ['DELETE', `/departments/${ID}/members/${OTHER_ID}`],
      permission: 'department.member.assign',
    },
    GrpcStatus.ABORTED,
    409,
  ],
];

describe('a refusal’s code', () => {
  let gateway: Gateway;
  let peers: Peers;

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

  beforeEach(() => {
    peers.reset();
    peers.auth.on('OrganizationService/GetOrganizationStatus').always({
      status: 'ORG_STATUS_ACTIVE',
    });
  });

  const cookie = (permission?: PermissionCode) =>
    `${GATEWAY_ENV.JWT_ACCESS_NAME}=${sign(
      {
        sub: OTHER_ID,
        organizationId: permission ? ID : null,
        isSuperAdmin: !permission,
        departmentIds: [],
        permissionCodes: permission ? [permission] : [],
        isEmailVerified: true,
      },
      TEST_KEYS.access(),
      { algorithm: 'RS256', expiresIn: '15m' },
    )}`;

  rowFor('Ops')('has a row for every code', () => {
    expect(ROWS.map(([{ code }]) => code).sort()).toEqual(
      Object.values(RefusalCode).sort(),
    );
  });

  rowFor('Ops').each(ROWS.map((row) => [row[0].code, row[3], row] as const))(
    '**`%s` is `details` on a %i**',
    async (_code, http, [details, route, code, , marked]) => {
      const text = withRefusalCode('It was refused.', details);
      peers[route.peer]
        .on(route.rpc)
        .fail(code, marked ? withHttpStatus(http, text) : text);

      const [method, path, body] = route.request;
      const response = await new Session(gateway.baseUrl).request(
        method,
        `${API}${path}`,
        { body, headers: { cookie: cookie(route.permission) } },
      );

      expect(response.body).toMatchObject({
        statusCode: http,
        error: 'It was refused!',
        details,
      });
      expect(response.status).toBe(http);
    },
  );
});
