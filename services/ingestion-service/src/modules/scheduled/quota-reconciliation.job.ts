import { Injectable, Logger } from '@nestjs/common';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { PrismaService } from '../prisma/prisma.service';
import { QuotaCounterService } from '../ai-ledger/quota-counter.service';
import { AuthReferenceService } from '../auth-client/auth-reference.service';
import { AiLedgerService } from '../ai-ledger/ai-ledger.service';
import { systemContext } from '@synapsedesk/contracts';

/**
 * How far back to look for tenants worth reconciling.
 *
 * Only decides WHO to examine, never what to sum — each tenant's own
 * `billing_cycle_start` decides that. Wide enough that an hourly sweep cannot
 * miss a tenant between runs even after a long outage.
 */
export const RECENT_SPEND_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

/**
 * Re-derives spend from the LEDGER and raises the Redis counter to it, never
 * lowering it.
 *
 * Below the ledger, the counter missed charges (a charge fails open when Redis
 * is down), and is raised. Above it by more than rag-service's outbox still
 * owes, spend never reached the ledger or was priced differently: logged at
 * error and kept, since lowering the counter would hand the tenant that
 * allowance back while billing, which reads the ledger, never sees it.
 *
 * The direction matters: `SUM(estimated_cost_micros)` is the DEFINITION of
 * spend (RDM §1.14) and the counter is a cache of it, so reconciliation only
 * ever moves the counter, never the ledger.
 */
@Injectable()
export class QuotaReconciliationJob {
  private readonly logger = new Logger(QuotaReconciliationJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly counter: QuotaCounterService,
    private readonly authReference: AuthReferenceService,
    private readonly ledger: AiLedgerService,
  ) {}

  /**
   * Reconciles one tenant's counter for the cycle it is currently in.
   *
   * Per tenant rather than a global sweep: the cycle start differs per tenant,
   * so there is no single window to sum over, and a job that assumed one would
   * silently reconcile everyone against whichever tenant's cycle it picked.
   */
  async reconcile(organizationId: string, cycleStart: Date): Promise<bigint> {
    // The counter and the pending sum FIRST, the ledger second. An entry the
    // drainer settles between the reads leaves the pending sum as its row
    // joins the ledger: read in this order, it is counted in both, which can
    // hide a loss for an hour but never invent one; read the other way round,
    // it is in neither, and a "spend lost" error would be false.
    const reads = await Promise.all([
      this.counter.spentMicros(organizationId, cycleStart),
      this.counter.pendingMicros(organizationId, cycleStart),
    ]).catch((error: unknown) => {
      // Non-fatal for one tenant, so a sweep over many does not stop at the
      // first unreachable key.
      this.logger.error(
        `Could not reconcile ${organizationId}: ${formatErrorMsg(error)}`,
      );
      return null;
    });

    const result = await this.prisma
      .scoped(systemContext(organizationId))
      .aiGeneration.aggregate({
        // Billed rows only: a repeat of a unit already billed stays on the
        // ledger, unbilled, and isn't the tenant's spend.
        where: { createdAt: { gte: cycleStart }, billed: true },
        _sum: { estimatedCostMicros: true },
      });
    const truth = result._sum.estimatedCostMicros ?? 0n;
    if (!reads) return truth;
    const [before, pending] = reads;

    if (before < truth) {
      // Charges the counter missed (a charge fails open when Redis is down):
      // raised, logged at WARN.
      try {
        const after = await this.counter.raiseTo(
          organizationId,
          cycleStart,
          truth,
        );
        this.logger.warn(
          `Reconciled ${organizationId}: counter ${before} raised to ledger ${truth} (now ${after})`,
        );
      } catch (error) {
        this.logger.error(
          `Could not reconcile ${organizationId}: ${formatErrorMsg(error)}`,
        );
      }
    } else if (before - pending > truth) {
      // Above the ledger by more than the outbox still owes it: spend that
      // never reached the ledger, or was priced differently on the way. The
      // counter is kept: lowering it would hand the tenant that allowance
      // back, and billing would never see it.
      this.logger.error(
        `Counter for ${organizationId} is ${before - pending - truth} micros above the ledger plus pending spend (counter ${before}, pending ${pending}, ledger ${truth}): spend lost or mispriced; the counter is kept`,
      );
    }

    // Every counter read here is checked against the quota thresholds: the
    // backstop for a charge whose ledger row never arrived. One already
    // announced this cycle never fires again.
    await this.ledger
      .alertOnCounter(organizationId)
      .catch((error: unknown) =>
        this.logger.error(
          `Quota threshold check failed for ${organizationId}: ${formatErrorMsg(error)}`,
        ),
      );

    return truth;
  }

  /**
   * Every tenant with recent spend, each reconciled against **its OWN cycle**.
   *
   * **This took no parameter by design**. The previous signature
   * was `reconcileAll(cycleStart: Date)`, which applied one date to every
   * tenant and directly contradicted the warning on `reconcile()` above.
   *
   * The consequence was not a wrong log line. `QuotaCounterService` keys on
   * `quota:{org}:{cycleStartEpoch}`, so reconciling with the wrong cycle wrote
   * the corrected total **under a key the gate never reads** while leaving the
   * real key's drift untouched: a sweep that reported success and corrected
   * nothing. For a tenant whose cycle began after the passed date, the summed
   * "truth" also included spend from before their cycle started — so the number
   * written was wrong as well as misfiled.
   *
   * Cycles are resolved in ONE bulk call rather than one per tenant, and a
   * tenant whose cycle cannot be resolved is SKIPPED rather than guessed at.
   */
  async reconcileAll(): Promise<number> {
    // A window wide enough to catch anyone who has spent recently, without
    // scanning the whole ledger. It only decides WHO to look at — each tenant's
    // own cycle then decides what to sum, which is the part that must be right.
    const since = new Date(Date.now() - RECENT_SPEND_WINDOW_MS);

    const tenants = await this.prisma
      .unscoped('cross-tenant job')
      .aiGeneration.groupBy({
        by: ['organizationId'],
        where: { createdAt: { gte: since } },
      });
    if (tenants.length === 0) return 0;

    const { cycles, deleted } = await this.authReference.listOrganizationCycles(
      tenants.map((tenant) => tenant.organizationId),
    );

    let reconciled = 0;

    for (const tenant of tenants) {
      const cycleStart = cycles.get(tenant.organizationId);

      // Deleted, its spend still inside the window: nothing to reconcile and
      // nothing wrong, so no warning.
      if (deleted.has(tenant.organizationId)) continue;

      if (!cycleStart) {
        // Skipped, not defaulted. Reconciling against a guessed cycle is the
        // bug this method was rewritten to remove, and the existing drift
        // simply waits for the next hourly run.
        this.logger.warn(
          `No billing cycle for ${tenant.organizationId} (not an organization ` +
            `auth knows); skipping its reconciliation rather than using a guess`,
        );
        continue;
      }

      await this.reconcile(tenant.organizationId, cycleStart);
      reconciled++;
    }

    return reconciled;
  }
}
