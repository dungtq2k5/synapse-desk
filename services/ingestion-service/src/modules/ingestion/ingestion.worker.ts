import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import { QdrantService } from '../qdrant/qdrant.service';
import { INGESTION_QUEUE, INGESTION_JOB_NAME } from '@synapsedesk/contracts';
import { IngestionJobData, IngestionProcessor } from './ingestion.processor';
import {
  INGESTION_OUTCOMES,
  type IngestionOutcome,
} from '../../common/configs/ingestion.config';

/**
 * The BullMQ half — retries, concurrency and nothing else.
 *
 * All the domain logic is in `IngestionProcessor`, which knows nothing about
 * queues. That split is what lets the pipeline be tested by calling one method
 * with one object, rather than by starting Redis and waiting for a worker to
 * pick something up — and a pipeline whose tests are slow and racy is a
 * pipeline that stops being tested.
 */
@Processor(INGESTION_QUEUE, {
  // Deliberately low. Each job holds a whole document in memory, parses it on
  // the CPU and makes several embedding calls; a high concurrency here turns
  // one large upload burst into an out-of-memory kill rather than a queue.
  concurrency: 2,
})
export class IngestionWorker extends WorkerHost {
  private readonly logger = new Logger(IngestionWorker.name);

  constructor(
    private readonly processor: IngestionProcessor,
    private readonly qdrant: QdrantService,
  ) {
    super();
  }

  async process(job: Job<IngestionJobData>, token?: string): Promise<void> {
    if (job.name !== INGESTION_JOB_NAME) {
      this.logger.warn(`Ignoring unknown job '${job.name}' on this queue`);
      return;
    }

    // Held, not failed, while the configured model has no complete collection.
    await this.qdrant.holdUnlessReady(job, token);

    const closing = this.closingSignal();
    let outcome: IngestionOutcome;
    try {
      // `attemptsMade` counts the attempts that already failed, so this one is
      // the last when no further attempt is left after it.
      outcome = await this.processor.process(
        job.data,
        job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
        closing.signal,
      );
    } finally {
      closing.release();
    }

    // Stopped between batches by a shutdown: back in the queue now, without
    // using an attempt (`DelayedError`, as `holdUnlessReady` does). Another
    // worker resumes it from the first batch not yet written.
    if (outcome === INGESTION_OUTCOMES.INTERRUPTED) {
      await job.moveToDelayed(Date.now(), token);
      throw new DelayedError();
    }

    // A deferral is a SUCCESS as far as BullMQ is concerned, and that is the
    // point: throwing would burn the retry budget and eventually mark the job
    // failed, which is exactly the outcome RDM §1.14 forbids — a tenant who
    // overspent on chat must not also lose document onboarding. The requeue is
    // the cycle-roll drain, not a retry.
    if (outcome === INGESTION_OUTCOMES.DEFERRED) {
      this.logger.debug(`Job ${job.id} deferred; awaiting the cycle roll`);
    }
  }

  /**
   * Aborted once the worker begins closing (BullMQ emits `closing` at the
   * start of `close()`, before it waits for the current jobs), so the run
   * stops at its next batch instead of running into the forced close.
   */
  private closingSignal(): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (this.worker.closing) abort();
    this.worker.on('closing', abort);

    return {
      signal: controller.signal,
      release: () => this.worker.off('closing', abort),
    };
  }
}
