import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import {
  cycleEpochSeconds,
  quotaCounterKey,
  quotaPendingKey,
  QUOTA_COUNTER_TTL_SECONDS,
} from '@synapsedesk/contracts';
import { formatErrorMsg, ShutdownCoordinator } from '@synapsedesk/nest-common';

export const QUOTA_REDIS = Symbol('QUOTA_REDIS');

/**
 * The runtime spend counter — RDM §1.14.
 *
 * `SUM(estimated_cost_micros) WHERE organization_id = ? AND created_at >
 * billing_cycle_start` is the DEFINITION of spend and an unacceptable hot-path
 * query: a growing scan on every AI request. This is the fast answer; the
 * ledger is the true one, and a scheduled job reconciles them.
 *
 * Nothing here caches. Every method is one Redis round trip, because the whole
 * reason this exists is that the alternative was a Postgres scan.
 */
@Injectable()
export class QuotaCounterService {
  private readonly logger = new Logger(QuotaCounterService.name);

  constructor(
    @Inject(QUOTA_REDIS) private readonly redis: Redis,
    coordinator: ShutdownCoordinator,
  ) {
    // Closed with the stores, last (`ShutdownCoordinator`).
    coordinator.register('stores', 'quota redis', () =>
      this.redis.disconnect(),
    );
  }

  /**
   * Reads the counter. Throws if Redis is unreachable — FAILS CLOSED.
   *
   * This is the one place a cache miss must not mean "allow". Returning 0 on a
   * connection error would open the gate for every tenant simultaneously, at
   * exactly the moment nobody can see what is being spent. The caller turns
   * this into a refusal.
   */
  async spentMicros(
    organizationId: string,
    billingCycleStart: Date,
  ): Promise<bigint> {
    const raw = await this.redis.get(
      quotaCounterKey(organizationId, billingCycleStart),
    );

    // An absent key is a genuine zero — a new cycle, or a tenant who has not
    // spent yet. Distinct from an unreachable Redis, which throws above.
    return raw ? BigInt(raw) : 0n;
  }

  /**
   * SYNCHRONOUS and awaited by the caller. A single INCRBY, sub-millisecond.
   *
   * On the hot path deliberately: this is the only thing standing between a
   * burst of concurrent requests and all of them passing a stale gate. An
   * asynchronous increment means N requests read the same value, all pass, and
   * all spend — reconciliation then reports the overrun after the money is
   * gone.
   *
   * The TTL is refreshed on every charge rather than set once at creation. A
   * key created at the start of a cycle with a fixed 60-day TTL would expire
   * mid-cycle for a long billing period, silently resetting a tenant's spend to
   * zero — which reads as a generous bug rather than a broken counter.
   */
  async charge(
    organizationId: string,
    billingCycleStart: Date,
    costMicros: bigint,
    billingKey?: string,
  ): Promise<bigint> {
    if (costMicros <= 0n)
      return this.spentMicros(organizationId, billingCycleStart);

    const key = quotaCounterKey(organizationId, billingCycleStart);

    if (billingKey) {
      // **One script, so the mark and the increment can't be split.** A unit
      // already charged this cycle is not charged again; the ledger's
      // unbilled row is what logs the repeat, so this skip is silent. The
      // mark is the fast copy of the ledger's billed row, and reconciliation
      // realigns the two if Redis loses it.
      const total = (await this.redis.eval(
        CHARGE_ONCE,
        2,
        key,
        // Its own prefix, not under `quota:`: the counters are the only
        // keys there.
        `quota-billed:${organizationId}:${cycleEpochSeconds(billingCycleStart)}:${billingKey}`,
        costMicros.toString(),
        QUOTA_COUNTER_TTL_SECONDS,
      )) as number | null;

      return BigInt(total ?? 0);
    }

    const [incremented] = await this.redis
      .multi()
      .incrby(key, Number(costMicros))
      .expire(key, QUOTA_COUNTER_TTL_SECONDS)
      .exec()
      .then((results) => results ?? []);

    return BigInt((incremented?.[1] as number | undefined) ?? 0);
  }

  /**
   * Raises the counter to the ledger's total, never lowers it: the
   * reconciliation path. Returns the counter after.
   *
   * Only up: a counter below the ledger missed charges (a charge fails open
   * when Redis is down), while one above it is spend still on its way to the
   * ledger, or lost, and lowering it would hand the tenant that allowance back.
   * The compare and the SET are one Lua call, so a charge landing between them
   * is never overwritten.
   */
  async raiseTo(
    organizationId: string,
    billingCycleStart: Date,
    ledgerMicros: bigint,
  ): Promise<bigint> {
    const after = (await this.redis.eval(
      RAISE_TO,
      1,
      quotaCounterKey(organizationId, billingCycleStart),
      ledgerMicros.toString(),
      QUOTA_COUNTER_TTL_SECONDS,
    )) as string;
    return BigInt(after);
  }

  /**
   * What rag-service's outbox still owes the ledger for this tenant's cycle,
   * in micros: charged to the counter, not yet a ledger row.
   */
  async pendingMicros(
    organizationId: string,
    billingCycleStart: Date,
  ): Promise<bigint> {
    const raw = await this.redis.get(
      quotaPendingKey(organizationId, billingCycleStart),
    );
    return raw ? BigInt(raw) : 0n;
  }

  /** Whether Redis is answering at all — used by the gate's fail-closed path. */
  async isReachable(): Promise<boolean> {
    try {
      await this.redis.ping();
      return true;
    } catch (error) {
      this.logger.error(`Quota Redis unreachable: ${formatErrorMsg(error)}`);
      return false;
    }
  }
}

/**
 * Marks the unit (KEYS[2]) and increments the counter (KEYS[1]) by ARGV[1],
 * both expiring with the counter (ARGV[2]); a unit already marked increments
 * nothing. Returns the counter either way.
 */
const CHARGE_ONCE = `
if redis.call('SET', KEYS[2], '1', 'NX', 'EX', ARGV[2]) then
  local total = redis.call('INCRBY', KEYS[1], ARGV[1])
  redis.call('EXPIRE', KEYS[1], ARGV[2])
  return total
end
return tonumber(redis.call('GET', KEYS[1]) or '0')
`;

/**
 * Sets the counter to ARGV[1] only when it is lower. Compared as numbers: Lua's
 * are doubles, exact for any micros total under 2^53.
 */
const RAISE_TO = `
local current = redis.call('GET', KEYS[1]) or '0'
if tonumber(current) < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
  return ARGV[1]
end
return current
`;
