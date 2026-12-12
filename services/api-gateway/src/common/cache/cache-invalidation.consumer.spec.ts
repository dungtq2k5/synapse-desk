import { Logger } from '@nestjs/common';
import { CACHE_SCOPES } from '../config/cache.config';
import type { OrganizationStatusService } from '../organization-status/organization-status.service';
import { CacheInvalidationConsumer } from './cache-invalidation.consumer';
import type { CacheService } from './cache.service';

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('what each cache event drops', () => {
  const build = (removed: Promise<number> = Promise.resolve(0)) => {
    const invalidateScope = jest.fn(() => removed);
    const invalidate = jest.fn(() => Promise.resolve());
    const consumer = new CacheInvalidationConsumer(
      { invalidateScope } as unknown as CacheService,
      { invalidate } as unknown as OrganizationStatusService,
    );
    return { consumer, invalidateScope, invalidate };
  };
  const spy = (level: 'debug' | 'warn' | 'error') =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  afterEach(() => jest.restoreAllMocks());

  it('a document event drops the tenant’s documents', () => {
    const { consumer, invalidateScope } = build();
    consumer.documentChanged({ organizationId: 'org-1' });
    expect(invalidateScope.mock.calls).toEqual([
      ['org-1', CACHE_SCOPES.documents],
    ]);
  });

  it('a plan change drops settings and organizations, and the lifecycle status', () => {
    const { consumer, invalidateScope, invalidate } = build();
    consumer.entitlementsChanged({ organizationId: 'org-1' });
    expect(invalidateScope.mock.calls).toEqual([
      ['org-1', CACHE_SCOPES.settings],
      ['org-1', CACHE_SCOPES.organizations],
    ]);
    expect(invalidate).toHaveBeenCalledWith('org-1');
  });

  it('a plan change with no tenant leaves the status alone', () => {
    const { consumer, invalidate } = build();
    spy('warn');
    consumer.entitlementsChanged({});
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('**an event that arrives as nothing at all is warned about, not a crash**', () => {
    const warned = spy('warn');
    const { consumer, invalidateScope, invalidate } = build();

    expect(() => consumer.ticketChanged(undefined)).not.toThrow();
    expect(() => consumer.entitlementsChanged(null)).not.toThrow();
    expect(invalidateScope).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledWith(
      `Cache event for scope ${CACHE_SCOPES.tickets} carried no tenant`,
    );
  });

  it('names the scope an event with no tenant was for', () => {
    const warned = spy('warn');
    build().consumer.ticketChanged({ organizationId: 7 });
    expect(warned).toHaveBeenCalledWith(
      `Cache event for scope ${CACHE_SCOPES.tickets} carried no tenant`,
    );
  });

  it('logs how many entries it dropped, and nothing when there were none', async () => {
    const debug = spy('debug');
    build(Promise.resolve(3)).consumer.ticketChanged({
      organizationId: 'org-1',
    });
    build(Promise.resolve(0)).consumer.ticketChanged({
      organizationId: 'org-2',
    });
    await settle();
    expect(debug.mock.calls).toEqual([
      [`Dropped 3 ${CACHE_SCOPES.tickets} entries for org-1`],
    ]);
  });

  it('logs a failed invalidation with its scope and cause', async () => {
    const error = spy('error');
    build(Promise.reject(new Error('Redis is down'))).consumer.ticketChanged({
      organizationId: 'org-1',
    });
    await settle();
    expect(error).toHaveBeenCalledWith(
      `Cache invalidation failed for ${CACHE_SCOPES.tickets}: Redis is down!`,
    );
  });
});
