import { lastValueFrom, of } from 'rxjs';
import { sha256Hex } from '@synapsedesk/nest-common';
import { CacheableInterceptor } from './cacheable.interceptor';
import { CACHEABLE_KEY } from '../decorators/cacheable.decorator';

const jwt = (overrides: object = {}) => ({
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: ['d-2', 'd-1'],
  permissionCodes: [],
  isEmailVerified: true,
  ...overrides,
});

const contextFor = (request: object | undefined) =>
  ({
    getHandler: () => 'handler',
    getClass: () => 'class',
    switchToHttp: () => ({ getRequest: () => request }),
  }) as never;

const get = (user: unknown, extra: object = {}) => ({
  method: 'GET',
  user,
  params: { id: 't-1' },
  query: { page: '2' },
  ip: '10.0.0.1',
  socket: {},
  headers: {},
  get: () => undefined,
  ...extra,
});

describe('CacheableInterceptor', () => {
  const setup = (options: object | undefined) => {
    const reflector = { getAllAndOverride: jest.fn(() => options) };
    const cache = {
      wrap: jest.fn(
        (_key: unknown, _ttl: number, load: () => Promise<unknown>) => load(),
      ),
    };
    const interceptor = new CacheableInterceptor(
      reflector as never,
      cache as never,
    );
    const run = (request: object | undefined) =>
      lastValueFrom(
        interceptor.intercept(contextFor(request), {
          handle: () => of('fresh'),
        }),
      );
    return { reflector, cache, run };
  };

  it('**a tenant-wide route is cached by tenant, scope, params and query, for its TTL**', async () => {
    const { reflector, cache, run } = setup({
      scope: 'tickets',
      ttlSeconds: 30,
      varyBy: 'tenant',
    });

    await expect(run(get(jwt()))).resolves.toBe('fresh');

    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(CACHEABLE_KEY, [
      'handler',
      'class',
    ]);
    expect(cache.wrap).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        scope: 'tickets',
        params: { id: 't-1', page: '2' },
      },
      30,
      expect.any(Function),
    );
  });

  it('**a per-caller route adds a digest of what the caller can see**, order-blind', async () => {
    const { cache, run } = setup({
      scope: 'tickets',
      ttlSeconds: 30,
      varyBy: 'caller',
    });

    await run(get(jwt()));
    await run(get(jwt({ departmentIds: ['d-1', 'd-2'] })));
    await run(get(jwt({ isSuperAdmin: true })));

    const digests = cache.wrap.mock.calls.map(
      ([key]) =>
        (key as { params: { __visibility: string } }).params.__visibility,
    );
    expect(digests[0]).toBe(sha256Hex('d-1,d-2').slice(0, 16));
    expect(digests[1]).toBe(digests[0]);
    expect(digests[2]).toBe(sha256Hex('super-admin').slice(0, 16));
  });

  it.each([
    ['a route that is not cacheable', undefined, get(jwt())],
    [
      'a write',
      { scope: 'tickets', ttlSeconds: 30, varyBy: 'tenant' },
      get(jwt(), { method: 'POST' }),
    ],
    [
      'no request',
      { scope: 'tickets', ttlSeconds: 30, varyBy: 'tenant' },
      undefined,
    ],
    [
      'a caller with no tenant',
      { scope: 'tickets', ttlSeconds: 30, varyBy: 'tenant' },
      get(jwt({ organizationId: null })),
    ],
    [
      'no caller',
      { scope: 'tickets', ttlSeconds: 30, varyBy: 'tenant' },
      get(undefined),
    ],
  ])('**%s is answered fresh, never cached**', async (_, options, request) => {
    const { cache, run } = setup(options);

    await expect(run(request)).resolves.toBe('fresh');
    expect(cache.wrap).not.toHaveBeenCalled();
  });
});
