import { Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  repeatJobId,
  jobsOwnedBy,
  SCHEDULE_CRON,
  SCHEDULED_JOBS,
  SCHEDULER_QUEUE,
} from '@synapsedesk/contracts';
import {
  JobHealthService,
  JobRunRecorder,
  SchedulerRegistrar,
} from '@synapsedesk/nest-common';
import { E2eFixture, bootstrapE2eTest } from '../utils';
import { SchedulerProcessor } from '../../src/modules/scheduler/scheduler.processor';
import { MessagesService } from '../../src/modules/messages/messages.service';
import { OutageRetries } from '../../src/modules/scheduler/outage-retries';
import { StorageReferenceService } from '../../src/modules/storage-client/storage-reference.service';
import { TicketRollupJob } from '../../src/modules/analytics/ticket-rollup.job';

/**
 * The clock `TicketRollupJob` never had.
 *
 * Without it, `ticket_daily_stats` and `agent_daily_stats` were never written
 * and **all six analytics endpoints returned zeros** — correctly, from empty
 * tables, which is exactly why every test passed.
 */
describe('The scheduler (e2e)', () => {
  let fx: E2eFixture;
  let processor: SchedulerProcessor;
  let registrar: SchedulerRegistrar;
  let queue: Queue;

  const runJob = (name: string) =>
    processor.process({ name, data: {} } as never);

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    processor = fx.moduleRef.get(SchedulerProcessor);
    registrar = fx.moduleRef.get(SchedulerRegistrar);
    queue = fx.moduleRef.get<Queue>(getQueueToken(SCHEDULER_QUEUE.ticket));
  });

  beforeEach(async () => {
    await fx.reset();
    jest.restoreAllMocks();
    // Repeat entries live in Redis, not Postgres, so `reset()` does not touch
    // them — and a leftover from the previous test would make the duplicate
    // assertions meaningless.
    for (const scheduler of await queue.getJobSchedulers()) {
      await queue.removeJobScheduler(scheduler.key);
    }
  });

  afterAll(() => fx.close());

  it('1. registers the daily rollup on boot', async () => {
    await registrar.onApplicationBootstrap();

    // By name: the list is ordered by next run, which the time of day decides.
    const daily = (await queue.getJobSchedulers()).filter(
      ({ name }) => name === SCHEDULED_JOBS.ANALYTICS_DAILY,
    );

    expect(daily).toEqual([
      expect.objectContaining({
        key: repeatJobId(SCHEDULED_JOBS.ANALYTICS_DAILY),
        pattern: SCHEDULE_CRON[SCHEDULED_JOBS.ANALYTICS_DAILY],
      }),
    ]);
  });

  it('2. **restarting does not create a duplicate schedule**', async () => {
    // The redeploy bug: without a stable id every deploy adds another entry
    // for the same cron, and the rollup begins running twice — with no error
    // anywhere, because each run individually succeeds and the job is
    // idempotent. Idempotency makes this survivable, which is precisely why it
    // would never be noticed.
    await registrar.onApplicationBootstrap();
    await registrar.onApplicationBootstrap();
    await registrar.onApplicationBootstrap();

    expect(await queue.getJobSchedulers()).toHaveLength(
      jobsOwnedBy('ticket').length,
    );
  });

  it('3. **the tick actually calls the rollup** — the whole point', async () => {
    // The one assertion that would have failed before the scheduler landed: the job existed
    // and nothing invoked it.
    const run = jest
      .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
      .mockResolvedValue({ tenants: 0, ticketRows: 0, agentRows: 0 });

    await runJob(SCHEDULED_JOBS.ANALYTICS_DAILY);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('4. asks for a TRAILING window, so one UTC schedule serves every timezone', async () => {
    // A tenant whose local day closes after 02:00 UTC is picked up by the next
    // run's window. Narrow this to a single day and the schedule silently
    // starts losing the last day for every tenant east of UTC — which is most
    // of them, and which nothing would report.
    const run = jest
      .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
      .mockResolvedValue({ tenants: 0, ticketRows: 0, agentRows: 0 });

    await runJob(SCHEDULED_JOBS.ANALYTICS_DAILY);

    const [, days] = run.mock.calls[0];
    expect(days).toBeGreaterThan(1);
  });

  it('**hands lost answers over every minute, under its own run record**', async () => {
    const handOver = jest
      .spyOn(fx.moduleRef.get(MessagesService), 'handOverLost')
      .mockResolvedValueOnce(2)
      .mockRejectedValueOnce(new Error('1 lost answer(s) not handed over'));
    const record = () =>
      fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: SCHEDULED_JOBS.ANSWER_HANDOVER },
      });

    await runJob(SCHEDULED_JOBS.ANSWER_HANDOVER);
    expect((await record()).lastSucceededAt).not.toBeNull();
    await expect(runJob(SCHEDULED_JOBS.ANSWER_HANDOVER)).rejects.toThrow();
    expect((await record()).consecutiveFailures).toBe(1);
    handOver.mockRestore();
  });

  it('5. a failing run RETHROWS, so BullMQ retries and the state records it', async () => {
    // Unlike ingestion-service's multi-step sequence, there is nothing after
    // this to protect — so the honest thing is to fail loudly. A swallowed
    // error here would be a job whose state says "completed" having done
    // nothing, which is the failure mode the scheduler exists to prevent.
    jest
      .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
      .mockRejectedValue(new Error('rollup exploded'));

    await expect(runJob(SCHEDULED_JOBS.ANALYTICS_DAILY)).rejects.toThrow(
      'rollup exploded',
    );
  });

  it('6. **an unknown job FAILS rather than reporting success**', async () => {
    // This asserted `resolves.toBeUndefined()`, and this processor is where the
    // shared-queue bug was OBSERVED: `ledger-hourly` and `auth-hourly` arrived
    // here, took this branch, and were recorded as COMPLETE — so their
    // schedules advanced and those runs were lost.
    //
    // With one queue per service the name can only be a repeat entry from an
    // older deploy, which belongs in `failed` where somebody can see it. The
    // repeat entry's `attempts: 3` is what bounds the retries the old comment
    // was afraid of.
    const run = jest.spyOn(fx.moduleRef.get(TicketRollupJob), 'run');

    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    await expect(runJob('analytics-weekly-from-2024')).rejects.toThrow(
      "Unknown scheduled job 'analytics-weekly-from-2024'",
    );
    expect(error).toHaveBeenCalledWith(
      "Unknown scheduled job 'analytics-weekly-from-2024'",
    );
    error.mockRestore();
    expect(run).not.toHaveBeenCalled();
  });

  /**
   * The heartbeat.
   *
   * The jobs not running was not the deepest problem. **Nothing anywhere could
   * tell you they were not running**, and a job that never runs logs nothing at
   * all. These rows are what a staleness alert reads.
   */
  describe('the heartbeat', () => {
    it('7. a successful run records last_succeeded_at', async () => {
      jest
        .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
        .mockResolvedValue({ tenants: 1, ticketRows: 2, agentRows: 1 });

      await runJob(SCHEDULED_JOBS.ANALYTICS_DAILY);

      const row = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: SCHEDULED_JOBS.ANALYTICS_DAILY },
      });
      expect(row.lastSucceededAt).not.toBeNull();
      expect(row.consecutiveFailures).toBe(0);
      expect(row.lastError).toBeNull();
      expect(row.lastDurationMs).not.toBeNull();
    });

    it('7b. **the hourly run sweeps abandoned uploads with the grace setting**, and records its run (known gap 35)', async () => {
      const retries = fx.moduleRef.get(OutageRetries);
      jest.spyOn(retries, 'retryExtractions').mockResolvedValue(0);
      jest.spyOn(retries, 'retryOutcomes').mockResolvedValue(0);
      const sweep = jest
        .spyOn(fx.moduleRef.get(StorageReferenceService), 'sweepPendingUploads')
        .mockResolvedValue(2);

      await runJob(SCHEDULED_JOBS.TICKET_HOURLY);

      expect(sweep).toHaveBeenCalledWith(3600);
      const row = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: SCHEDULED_JOBS.TICKET_HOURLY },
      });
      expect(row.lastSucceededAt).not.toBeNull();
      expect(row.consecutiveFailures).toBe(0);
    });

    it('**7c. a step that fails doesn’t stop the ones after it**, and the run is a failure naming it', async () => {
      const retries = fx.moduleRef.get(OutageRetries);
      jest
        .spyOn(retries, 'retryExtractions')
        .mockRejectedValue(new Error('ingestion is down'));
      const outcomes = jest
        .spyOn(retries, 'retryOutcomes')
        .mockResolvedValue(0);
      const sweep = jest
        .spyOn(fx.moduleRef.get(StorageReferenceService), 'sweepPendingUploads')
        .mockResolvedValue(0);

      await expect(runJob(SCHEDULED_JOBS.TICKET_HOURLY)).rejects.toThrow(
        'Failed: attachment-extraction',
      );

      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(sweep).toHaveBeenCalledTimes(1);
    });

    it('8. **a failure records the error and KEEPS the previous success**', async () => {
      // The previous success is what the staleness alert reads. Clearing it
      // here would turn "broken since Tuesday" into "never ran" and lose the
      // one piece of information worth having.
      const rollup = jest.spyOn(fx.moduleRef.get(TicketRollupJob), 'run');

      rollup.mockResolvedValue({ tenants: 0, ticketRows: 0, agentRows: 0 });
      await runJob(SCHEDULED_JOBS.ANALYTICS_DAILY);

      const succeeded = (
        await fx.prisma.jobRun.findUniqueOrThrow({
          where: { jobName: SCHEDULED_JOBS.ANALYTICS_DAILY },
        })
      ).lastSucceededAt;

      rollup.mockRejectedValue(new Error('rollup exploded'));
      await expect(runJob(SCHEDULED_JOBS.ANALYTICS_DAILY)).rejects.toThrow();

      const after = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: SCHEDULED_JOBS.ANALYTICS_DAILY },
      });
      expect(after.lastSucceededAt).toEqual(succeeded);
      expect(after.lastError).toContain('rollup exploded');
      expect(after.consecutiveFailures).toBe(1);
    });

    it('9. consecutive failures ACCUMULATE, then reset on success', async () => {
      // A count that only ever grows is how a job failing every night for a
      // month reads as one failure; a count that never grows is how three
      // nights read as one.
      const rollup = jest
        .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
        .mockRejectedValue(new Error('nope'));

      await expect(runJob(SCHEDULED_JOBS.ANALYTICS_DAILY)).rejects.toThrow();
      await expect(runJob(SCHEDULED_JOBS.ANALYTICS_DAILY)).rejects.toThrow();

      expect(
        (
          await fx.prisma.jobRun.findUniqueOrThrow({
            where: { jobName: SCHEDULED_JOBS.ANALYTICS_DAILY },
          })
        ).consecutiveFailures,
      ).toBe(2);

      rollup.mockResolvedValue({ tenants: 0, ticketRows: 0, agentRows: 0 });
      await runJob(SCHEDULED_JOBS.ANALYTICS_DAILY);

      const recovered = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: SCHEDULED_JOBS.ANALYTICS_DAILY },
      });
      expect(recovered.consecutiveFailures).toBe(0);
      expect(recovered.lastError).toBeNull();
    });

    it('10. **a heartbeat write failure does not fail the job**', async () => {
      // The run already happened and already did its work. Throwing here would
      // turn a bookkeeping outage into a lost night's rollup, inverting the
      // entire point of the table.
      jest
        .spyOn(fx.moduleRef.get(TicketRollupJob), 'run')
        .mockResolvedValue({ tenants: 0, ticketRows: 0, agentRows: 0 });
      jest
        .spyOn(fx.prisma.jobRun, 'upsert')
        .mockRejectedValue(new Error('heartbeat table is gone'));

      await expect(
        runJob(SCHEDULED_JOBS.ANALYTICS_DAILY),
      ).resolves.toBeUndefined();
    });
  });

  /**
   * The BINDING.
   *
   * `JobRunRecorder` now lives in `packages/nest-common` and takes a `JobRunStore`.
   * `JobRunsModule` binds it to THIS service's `prisma.jobRun`, and three thin
   * bindings are three chances to wire the wrong one — a mistake that would
   * compile, because every delegate satisfies the interface structurally.
   *
   * The shared behavior is covered once, against a fake store, in
   * `packages/nest-common/src/utils/job-runs.spec.ts`. What is left to check here is
   * only what is local: that a run recorded through the injected recorder lands
   * in this service's own database, in the same failure domain as the work.
   */
  describe('The shared recorder is bound to THIS database', () => {
    it('11. a tracked run writes a row readable through this service’s Prisma', async () => {
      const recorder = fx.moduleRef.get(JobRunRecorder);

      await recorder.track('scope-reconcile', () => Promise.resolve(null));

      const row = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: 'scope-reconcile' },
      });
      expect(row.lastSucceededAt).not.toBeNull();
    });

    it('12. and JobHealthService reads back what the recorder wrote', async () => {
      // Both classes must be bound to the SAME delegate. Binding them to
      // different ones would compile and would silently produce a health page
      // that never showed the rows being written.
      const recorder = fx.moduleRef.get(JobRunRecorder);
      const health = fx.moduleRef.get(JobHealthService);

      await recorder.track('scope-reconcile', () => Promise.resolve(null));

      expect((await health.list()).map((row) => row.jobName)).toContain(
        'scope-reconcile',
      );
    });
  });
});
