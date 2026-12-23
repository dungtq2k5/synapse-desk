import { GatewayTimeoutException } from '@nestjs/common';
import { NEVER, of } from 'rxjs';
import {
  GRPC_DEADLINE_MS,
  UserProjection,
  unpackCallerContext,
} from '@synapsedesk/grpc-proto';
import {
  CACHE_SCOPES,
  ENTITY_TTL_SECONDS,
  entityScope,
  PERMISSION_CATALOG_TTL_SECONDS,
} from '../../config/cache.config';
import { createDepartmentLoader } from './department.loader';
import { createDocumentLoader } from './document.loader';
import { createPermissionCatalogLoader } from './permission-catalog.loader';
import { createUserSummaryLoader } from './user-summary.loader';

const caller = (organizationId: string | null = 'org-1') =>
  ({
    sub: 'u-1',
    organizationId,
    isSuperAdmin: false,
    departmentIds: [],
    permissionCodes: [],
    isEmailVerified: true,
    ip: '10.0.0.1',
    userAgent: 'jest/1',
  }) as never;

const missingCache = () => ({
  mget: jest.fn((inputs: { organizationId: string; scope: string }[]) =>
    Promise.resolve(
      inputs.map((input) => ({
        key: `${input.organizationId}:${input.scope}`,
        value: null,
      })),
    ),
  ),
  msetEx: jest.fn(() => Promise.resolve()),
  wrap: jest.fn((_key: unknown, _ttl: number, load: () => Promise<unknown>) =>
    load(),
  ),
});

const clientWith = (service: object) =>
  ({ getService: () => service }) as never;

describe('the user summary loader', () => {
  it('**reads each user’s entity key for the caller’s tenant, then asks for the misses, inactive included**', async () => {
    const cache = missingCache();
    const listUsersByIds = jest.fn(() => of({ summaries: [] }));

    await createUserSummaryLoader(
      clientWith({ listUsersByIds }),
      () => caller(),
      cache as never,
    ).load('u-9');

    expect(cache.mget).toHaveBeenCalledWith([
      { organizationId: 'org-1', scope: entityScope('user', 'u-9') },
    ]);
    const [request, metadata] = listUsersByIds.mock.calls[0] as unknown as [
      object,
      never,
    ];
    expect(request).toEqual({
      organizationId: 'org-1',
      userIds: ['u-9'],
      includeInactive: true,
      projection: UserProjection.USER_PROJECTION_SUMMARY,
    });
    expect(unpackCallerContext(metadata)).toMatchObject({
      sub: 'u-1',
      organizationId: 'org-1',
    });
  });

  it('**a caller with no tenant skips the cache and sends an empty tenant**', async () => {
    const cache = missingCache();
    const listUsersByIds = jest.fn(() => of({ summaries: [] }));

    await createUserSummaryLoader(
      clientWith({ listUsersByIds }),
      () => caller(null),
      cache as never,
    ).load('u-9');

    expect(cache.mget).not.toHaveBeenCalled();
    expect(
      (
        listUsersByIds.mock.calls[0] as unknown as [{ organizationId: string }]
      )[0].organizationId,
    ).toBe('');
  });
});

describe('a peer that never answers', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const silent = () => NEVER;
  it.each([
    [
      'users',
      () =>
        createUserSummaryLoader(
          clientWith({ listUsersByIds: silent }),
          () => caller(),
          missingCache() as never,
        ).load('u-9'),
    ],
    [
      'departments',
      () =>
        createDepartmentLoader(
          clientWith({ listDepartmentsByIds: silent }),
          () => caller(),
          missingCache() as never,
        ).load('d-9'),
    ],
    [
      'documents',
      () =>
        createDocumentLoader(clientWith({ listDocumentsByIds: silent }), () =>
          caller(),
        ).load('doc-9'),
    ],
    [
      'the permission catalog',
      () =>
        createPermissionCatalogLoader(
          clientWith({ listPermissions: silent }),
          () => caller(),
          missingCache() as never,
        ).load('org-1'),
    ],
  ])(
    '**%s: the edge fails at the deadline**, never holds the page',
    async (_, load) => {
      let outcome: unknown = 'waiting';
      load().catch((error: unknown) => (outcome = error));

      // The batch, then the cache read, come before the call is made.
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(GRPC_DEADLINE_MS);

      expect(outcome).toBeInstanceOf(GatewayTimeoutException);
    },
  );
});

describe('the department loader', () => {
  it('**reads each department’s entity key, then asks for the misses by id**', async () => {
    const cache = missingCache();
    const listDepartmentsByIds = jest.fn(() => of({ items: [] }));

    await createDepartmentLoader(
      clientWith({ listDepartmentsByIds }),
      () => caller(),
      cache as never,
    ).load('d-9');

    expect(cache.mget).toHaveBeenCalledWith([
      { organizationId: 'org-1', scope: entityScope('department', 'd-9') },
    ]);
    expect(
      (listDepartmentsByIds.mock.calls[0] as unknown as [object])[0],
    ).toEqual({ departmentIds: ['d-9'] });
    expect(ENTITY_TTL_SECONDS).toBe(300);
  });

  it('a caller with no tenant skips the cache', async () => {
    const cache = missingCache();

    await createDepartmentLoader(
      clientWith({ listDepartmentsByIds: () => of({ items: [] }) }),
      () => caller(null),
      cache as never,
    ).load('d-9');

    expect(cache.mget).not.toHaveBeenCalled();
  });
});

describe('the permission catalog loader', () => {
  it('**caches the catalog per tenant for an hour, and answers it for every key**', async () => {
    const cache = missingCache();
    const listPermissions = jest.fn(() => of({ items: [] }));
    const loader = createPermissionCatalogLoader(
      clientWith({ listPermissions }),
      () => caller(),
      cache as never,
    );

    const [first, second] = await Promise.all([
      loader.load('org-1'),
      loader.load('org-2'),
    ]);

    expect(cache.wrap).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        scope: CACHE_SCOPES.permissionsGraphql,
        params: {},
      },
      PERMISSION_CATALOG_TTL_SECONDS,
      expect.any(Function),
    );
    expect(PERMISSION_CATALOG_TTL_SECONDS).toBe(3600);
    expect(first).toEqual([]);
    expect(second).toBe(first);
    const [request, metadata] = listPermissions.mock.calls[0] as unknown as [
      object,
      never,
    ];
    expect(request).toEqual({});
    expect(unpackCallerContext(metadata)).toMatchObject({ sub: 'u-1' });
  });
});
