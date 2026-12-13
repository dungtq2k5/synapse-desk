import { Injectable, Logger } from '@nestjs/common';
import { RequestOrigin } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { LedgerOutboxClient } from './ledger-outbox.client';
import { MetricsRegistry } from './metrics.registry';

/** A scrape has no user: the read travels with an origin and no subject. */
const SCRAPE_ORIGIN: RequestOrigin = {
  ip: '127.0.0.1',
  userAgent: 'prometheus-scrape',
};

/** The series' one label: who owns the outbox. */
const OWNER = { owner_service: 'rag-service' } as const;

/**
 * Exports rag-service's AI-spend outbox as three gauges, read ON SCRAPE as the
 * job heartbeats are: `ai_spend_outbox_entries`,
 * `ai_spend_outbox_oldest_age_seconds` and `ai_spend_outbox_dead_entries`.
 *
 * **Absent, not stale, when rag-service doesn't answer.** Unlike the job
 * gauge, which keeps its last values, these are cleared: an outbox last seen
 * empty would read as healthy for as long as nobody can see it, which is
 * exactly when it may be filling. The `AiSpendOutboxUnseen` rule fires on the
 * absence.
 */
@Injectable()
export class LedgerOutboxMetricsCollector {
  private readonly logger = new Logger(LedgerOutboxMetricsCollector.name);

  constructor(
    private readonly metrics: MetricsRegistry,
    private readonly outbox: LedgerOutboxClient,
  ) {}

  async refresh(): Promise<void> {
    try {
      const state = await this.outbox.read(SCRAPE_ORIGIN);
      this.metrics.outboxEntries.set(OWNER, state.entries);
      this.metrics.outboxOldestAge.set(OWNER, state.oldestAgeSeconds);
      this.metrics.outboxDeadEntries.set(OWNER, state.deadEntries);
    } catch (error) {
      this.metrics.outboxEntries.reset();
      this.metrics.outboxOldestAge.reset();
      this.metrics.outboxDeadEntries.reset();
      this.logger.warn(
        `AI-spend outbox metrics refresh failed: ${formatErrorMsg(error)}`,
      );
    }
  }
}
