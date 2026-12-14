import { Logger } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { CacheInvalidationInterceptor } from './cache-invalidation.interceptor';
import { INVALIDATE_CACHE_KEY } from '../decorators/invalidate-cache.decorator';

const jwt = {
  sub: 'u-1',
  organizationId: 'org-1',
  isSuperAdmin: false,
  departmentIds: [],
  permissionCodes: [],
  isEmailVerified: true,
};

const contextFor = (user: unknown) =>
  ({
    getHandler: () => 'handler',
    getClass: () => 'class',
    switchToHttp: () => ({
      getRequest: () => ({
        user,
        headers: {},
        socket: {},
        get: () => undefined,
      }),
    }),
  }) as never;

describe('CacheInvalidationInterceptor', () => {
  const setup = (
    targets: unknown,
    invalidateScope = jest.fn(() => Promise.resolve(0)),
  ) => {
    const reflector = { getAllAndOverride: jest.fn(() => targets) };
    const interceptor = new CacheInvalidationInterceptor(
      reflector as never,
      { invalidateScope } as never,
    );
    const run = (user: unknown) =>
      lastValueFrom(
        interceptor.intercept(contextFor(user), {
          handle: () => of('written'),
        }),
      );
    return { reflector, invalidateScope, run };
  };
  afterEach(() => jest.restoreAllMocks());

  it('**after the write, drops each named scope for the caller’s tenant**, fixed or computed', async () => {
    const { reflector, invalidateScope, run } = setup([
      'tickets',
      () => ['entity:user:u-9'],
    ]);

    await expect(run(jwt)).resolves.toBe('written');

    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
      INVALIDATE_CACHE_KEY,
      ['handler', 'class'],
    );
    expect(invalidateScope.mock.calls).toEqual([
      ['org-1', 'tickets'],
      ['org-1', 'entity:user:u-9'],
    ]);
  });

  it.each([
    ['no targets', undefined],
    ['an empty target list', []],
  ])('**%s drops nothing**', async (_, targets) => {
    const { invalidateScope, run } = setup(targets);

    await expect(run(jwt)).resolves.toBe('written');
    expect(invalidateScope).not.toHaveBeenCalled();
  });

  it('**a caller with no tenant, or none at all, drops nothing**', async () => {
    const { invalidateScope, run } = setup(['tickets']);

    await run({ ...jwt, organizationId: null });
    await run(undefined);

    expect(invalidateScope).not.toHaveBeenCalled();
  });

  it('**a failed drop is logged by scope and the write still answers**, the next scope still dropped', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const invalidateScope = jest
      .fn()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValue(0);
    const { run } = setup(['tickets', 'documents'], invalidateScope);

    await expect(run(jwt)).resolves.toBe('written');

    expect(error).toHaveBeenCalledWith(
      'Cache invalidation failed for scope tickets: redis down!',
    );
    expect(invalidateScope).toHaveBeenLastCalledWith('org-1', 'documents');
  });
});
