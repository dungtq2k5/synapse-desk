import { Injectable } from '@nestjs/common';
import { toIsoDay } from '@synapsedesk/nest-common';
import { CacheService } from '../../common/cache/cache.service';
import { CACHE_SCOPES } from '../../common/config/cache.config';

/**
 * A range including TODAY changes constantly — today's rollup is provisional
 * until its conversations close.
 */
const OPEN_RANGE_TTL_SECONDS = 60;

/**
 * A CLOSED historical range changes only when a rollup is run over it, and a
 * run by hand clears these entries. So this can be long.
 */
const CLOSED_RANGE_TTL_SECONDS = 24 * 60 * 60;

/** What the key is built from. */
export type CacheKeyInput = {
  organizationId: string;
  endpoint: string;
  /** Every query parameter that changes the answer. Order-insensitive. */
  params: Record<string, unknown>;
};

/**
 * The analytics cache.
 *
 * Read-only, tolerant of staleness, and expensive to compute: the ideal cache
 * case, and the three decisions below are where the wins and the bugs are.
 *
 * **Keyed on `(organizationId, endpoint, params)`, never on the raw URL.**
 * `?from=A&to=B` and `?to=B&from=A` are the same query and must be the same
 * entry — a URL key halves the hit rate for free and does it invisibly.
 *
 * **TTL by range, not one global value.** Today's data changes constantly; last
 * quarter's cannot change at all. This is where most of the win is.
 *
 * **No invalidation on ticket writes.** Analytics is defined over daily rollups
 * that only change when the job runs, so wiring invalidation into the hot path
 * would add cache churn to every ticket create and buy nothing a TTL does not.
 */
@Injectable()
export class AnalyticsCacheService {
  constructor(private readonly cache: CacheService) {}

  /**
   * The key, delegated.
   *
   * **What stayed here is what is genuinely analytics**: the endpoint-to-scope
   * mapping. The tenant-first ordering,
   * the sorted parameters and the absent/empty collapse are properties every
   * cached read in the gateway needs, and they now live in one place instead of
   * being re-derived by the second caller who needs them.
   */
  buildKey(input: CacheKeyInput): string {
    return this.cache.buildKey(this.toCacheKey(input));
  }

  /**
   * How long to keep an answer, from whether the range is CLOSED.
   *
   * **This is the analytics-specific half and it stays.** A range is closed when
   * its end is strictly before today: nothing can change it except a rollup run over
   * it. Comparison is on the date string
   * rather than on instants, because the range is expressed in the tenant's
   * local days and an instant comparison would flip an hour early or late
   * depending on the server's zone.
   */
  ttlSecondsFor(to: string, today: string = toIsoDay(new Date())): number {
    return to < today ? CLOSED_RANGE_TTL_SECONDS : OPEN_RANGE_TTL_SECONDS;
  }

  /**
   * Read-through.
   *
   * A Redis failure serves the answer uncached — `CacheService` fails open, and
   * the alternative would mean a cache outage takes down every dashboard in the
   * product rather than merely slowing them.
   */
  wrap<T>(
    input: CacheKeyInput,
    ttlSeconds: number,
    produce: () => Promise<T>,
    keep?: (value: T) => boolean,
  ): Promise<T> {
    return this.cache.wrap(this.toCacheKey(input), ttlSeconds, produce, keep);
  }

  /**
   * Drops every analytics entry for a tenant.
   *
   * For a rollup run by hand, which changed numbers a cached closed range would
   * otherwise keep serving for a day.
   *
   * **Scoped to `analytics`, not to the tenant's whole cache.** Under the shared
   * prefix a tenant-wide wipe would now also drop the roles, departments and
   * organization entries, which this operation never meant and whose reads
   * would then all miss at once.
   */
  invalidateTenant(organizationId: string): Promise<number> {
    return this.cache.invalidateScope(organizationId, CACHE_SCOPES.analytics);
  }

  /** {@link invalidateTenant} for every tenant, after a run over all of them. */
  invalidateEveryTenant(): Promise<void> {
    return this.cache.invalidateScopeForEveryone(CACHE_SCOPES.analytics);
  }

  /** An endpoint in analytics terms → a generic cache key. */
  private toCacheKey(input: CacheKeyInput) {
    return {
      organizationId: input.organizationId,
      scope: `${CACHE_SCOPES.analytics}:${input.endpoint}` as const,
      params: input.params,
    };
  }
}
