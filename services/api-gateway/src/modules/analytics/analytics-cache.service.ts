import { Injectable } from '@nestjs/common';
import { DAY_MS, ROLLUP_TRAILING_DAYS, toIsoDay } from '@synapsedesk/contracts';
import { trailingWindow } from '@synapsedesk/core';
import { CacheService } from '../../common/cache/cache.service';
import { CACHE_SCOPES } from '../../common/config/cache.config';

/** A range the nightly rollups still rewrite the end of. */
const OPEN_RANGE_TTL_SECONDS = 60;

/**
 * A CLOSED range changes only when somebody runs a rollup over it by hand,
 * which clears these entries. So this can be long.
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
 * **TTL by range, not one global value.** The last few days are rewritten every
 * night; last quarter's cannot change at all. This is where most of the win is.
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
   * How long to keep an answer, from whether the range is CLOSED: it ends
   * before every day a nightly run may still recompute.
   */
  ttlSecondsFor(to: string, now = new Date()): number {
    const { since } = trailingWindow(now, ROLLUP_TRAILING_DAYS);
    // The run starts at `since`'s day in the tenant's zone: behind UTC, that is
    // the day before.
    const firstOpen = toIsoDay(new Date(since.getTime() - DAY_MS));

    return to < firstOpen ? CLOSED_RANGE_TTL_SECONDS : OPEN_RANGE_TTL_SECONDS;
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
