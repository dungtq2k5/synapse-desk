import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import {
  ROLLUP_TRAILING_DAYS,
  SCHEDULED_JOBS,
  SCHEDULER_QUEUE,
  type ScheduledJobName,
} from '@synapsedesk/contracts';
import {
  formatErrorMsg,
  JobRunRecorder,
  refuseUnknownJob,
} from '@synapsedesk/nest-common';
import { TicketRollupJob } from '../analytics/ticket-rollup.job';
import { OutageRetries } from './outage-retries';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import { MessagesService } from '../messages/messages.service';
import { PrismaService } from '../prisma/prisma.service';
import { sweepClaims } from '../tickets/create-claims';
import { sweepConfirmed } from '../attachment-binder/attachment-binder';

/**
 * The caller `TicketRollupJob` never had
 *
 * Without this, `ticket_daily_stats` and `agent_daily_stats` were never
 * written, and **all six analytics endpoints returned zeros** — correctly, from
 * empty tables, which is why every test passed.
 *
 * One step rather than a sequence: nothing in ticket-service has an ordering
 * constraint against anything else. The structure still matches
 * ingestion-service's deliberately — the next scheduled job added here will be
 * copied from whatever is already present, and two shapes for one concern is
 * how a third appears.
 */
@Processor(SCHEDULER_QUEUE.ticket, { concurrency: 1 })
export class SchedulerProcessor extends WorkerHost {
  private readonly logger = new Logger(SchedulerProcessor.name);

  constructor(
    private readonly rollup: TicketRollupJob,
    private readonly runs: JobRunRecorder,
    private readonly retries: OutageRetries,
    private readonly storage: StorageReferenceService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly messages: MessagesService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case SCHEDULED_JOBS.ANALYTICS_DAILY:
        return this.analyticsDaily(job.name);
      case SCHEDULED_JOBS.TICKET_HOURLY:
        return this.runs.track(job.name, () => this.hourly());
      case SCHEDULED_JOBS.ANSWER_HANDOVER:
        return this.runs.track(job.name, async () => {
          const handedOver = await this.messages.handOverLost();
          if (handedOver > 0) {
            this.logger.warn(
              `answer-handover: ${handedOver} lost answer(s) handed to a person`,
            );
          }
        });
      default:
        // **A defect, not routine cross-talk** — and the difference is what makes
        // throwing correct now.
        //
        // This branch used to `return`, which reported SUCCESS to BullMQ for work
        // nobody did. It is where the shared-queue bug was OBSERVED: all three
        // services ran a worker on one queue, so `ledger-hourly` and `auth-hourly`
        // arrived here, were logged as ignored, and were recorded as complete —
        // and their schedules advanced as though they had run.
        //
        // With one queue per service a job can only arrive at its owner, so a name
        // this build does not know is what the old comment always claimed it was:
        // a repeat entry left by an older deploy. It belongs in `failed`, where it
        // is visible and stops pretending the schedule ran.
        //
        // Retrying cannot bury the real jobs: the repeat entry carries
        // `attempts: 3` with exponential backoff, so this exhausts and stops.
        return refuseUnknownJob(job.name, this.logger);
    }
  }

  /**
   * Hourly: the two calls to ingestion-service an outage of it would lose,
   * tried again (`OutageRetries`), then the sweeps. None needs another, so one
   * that fails doesn't stop the rest; in sequence, so no two overlap.
   *
   * @throws when any step failed, naming each: the run is recorded as failed.
   */
  private async hourly(): Promise<void> {
    const failed: string[] = [];
    const step = async (name: string, run: () => Promise<string>) => {
      if (!(await this.step(name, run))) failed.push(name);
    };

    await step('attachment-extraction', async () => {
      const extracted = await this.retries.retryExtractions();
      return `${extracted} attachment(s) extracted`;
    });
    await step('draft-outcomes', async () => {
      const recorded = await this.retries.retryOutcomes();
      return `${recorded} outcome(s) recorded`;
    });
    // Uploads a confirm never claimed (an abandoned presign, a redelivered
    // mail's files, a cut-off ingest). Nothing older than the confirm window
    // can be confirmed; the grace is six times that.
    await step('pending-sweep', async () => {
      const deleted = await this.storage.sweepPendingUploads(
        this.config.getOrThrow<number>('PENDING_UPLOAD_GRACE_SECONDS'),
      );
      return `${deleted} abandoned upload(s) deleted`;
    });
    // Claims on questions a day old: a retry that late is a new question.
    await step('create-claims-sweep', async () => {
      const deleted = await sweepClaims(
        this.prisma.unscoped('cross-tenant job'),
      );
      return `${deleted} question claim(s) deleted`;
    });
    // Files confirmed at upload and never sent within a day: each object
    // deleted, then its row; a failed delete waits for the next run.
    await step('confirmed-attachments-sweep', async () => {
      const { deleted, waiting } = await sweepConfirmed(
        this.prisma.unscoped('cross-tenant job'),
        this.storage,
        this.logger,
      );
      return `${deleted} unsent file(s) deleted, ${waiting} awaiting a retry`;
    });

    if (failed.length > 0) {
      throw new Error(`Failed: ${failed.join(', ')}`);
    }
  }

  /** One step: its result or its failure logged. @returns whether it succeeded. */
  private async step(
    name: string,
    run: () => Promise<string>,
  ): Promise<boolean> {
    const startedAt = Date.now();
    try {
      const summary = await run();
      this.logger.log(`${name}: ${summary} (${Date.now() - startedAt}ms)`);
      return true;
    } catch (error) {
      this.logger.error(
        `${name} FAILED after ${Date.now() - startedAt}ms: ${formatErrorMsg(error)}`,
      );
      return false;
    }
  }

  private async analyticsDaily(name: ScheduledJobName): Promise<void> {
    const startedAt = Date.now();

    // Wrapped so a run that never happens is visible as an aging
    // `last_succeeded_at` rather than as silence.
    return this.runs.track(name, async () => {
      try {
        // **A TRAILING window, not yesterday.** This is what makes one 02:00 UTC
        // schedule correct for tenants in every timezone: a tenant whose local
        // day closes after 02:00 UTC is picked up by the next run. Narrow this to
        // a single day and the schedule silently starts losing the last day for
        // every tenant east of UTC.
        const outcome = await this.rollup.run(new Date(), ROLLUP_TRAILING_DAYS);

        this.logger.log(
          `ticket-rollup: ${outcome.tenants} tenant(s), ` +
            `${outcome.ticketRows} ticket row(s), ${outcome.agentRows} agent ` +
            `row(s) (${Date.now() - startedAt}ms)`,
        );
      } catch (error) {
        this.logger.error(
          `ticket-rollup FAILED after ${Date.now() - startedAt}ms: ` +
            formatErrorMsg(error),
        );

        // Rethrown so BullMQ retries and the job state records the failure — the
        // difference between "it broke" and "it was never wired", which look
        // identical from a dashboard of zeros.
        throw error;
      }
    });
  }
}
