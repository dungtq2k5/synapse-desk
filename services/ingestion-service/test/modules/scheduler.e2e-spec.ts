import { Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  AuditAction,
  AuditResourceType,
  repeatJobId,
  jobsOwnedBy,
  DocumentFlagType,
  DocumentStatus,
  PROJECTION_LAG_MS,
  SCHEDULE_CRON,
  SCHEDULED_JOBS,
  SCHEDULER_QUEUE,
} from '@synapsedesk/contracts';
import { compareAlphabetically } from '@synapsedesk/core';
import {
  AuditPublisher,
  JobHealthService,
  JobRunRecorder,
  SchedulerRegistrar,
} from '@synapsedesk/nest-common';
import { packRequestContext } from '@synapsedesk/grpc-proto';
import { E2eFixture, bootstrapE2eTest } from '../utils';
import { SchedulerProcessor } from '../../src/modules/scheduler/scheduler.processor';
import { ChunkUsageProjection } from '../../src/modules/scheduled/chunk-usage.projection';
import { DiscardedDraftSweep } from '../../src/modules/scheduled/discarded-draft.sweep';
import { DocumentFlagWriter } from '../../src/modules/scheduled/document-flag-writer';
import { QuotaReconciliationJob } from '../../src/modules/scheduled/quota-reconciliation.job';
import { AiGenerationRollupJob } from '../../src/modules/analytics/ai-generation-rollup.job';
import { AiLedgerGrpcController } from '../../src/modules/ai-ledger/ai-ledger-grpc.controller';
import { buildTenant, createChunks, createDocument } from '../factories';

/**
 * The scheduler.
 *
 * **The layer whose absence was the entire bug.** Six jobs in this service were
 * written correctly, exported, imported into `AppModule`, and invoked by
 * nothing. Nothing failed and nothing alerted, because a job that never runs
 * produces zeros rather than errors — and a zero is a valid answer.
 *
 * So these tests are about the CALLER rather than the work: that the schedule
 * registers, that it does not duplicate itself across deploys, that the daily
 * sequence runs in the one order that is unrecoverable if reversed, and that a
 * failure part-way does not cost the rest of the night.
 */
describe('The scheduler (e2e)', () => {
  let fx: E2eFixture;
  let processor: SchedulerProcessor;
  let registrar: SchedulerRegistrar;
  let queue: Queue;

  /** The private sequence methods, driven directly — the worker is stopped. */
  const runJob = (name: string) =>
    processor.process({ name, data: {} } as never);

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    processor = fx.moduleRef.get(SchedulerProcessor);
    registrar = fx.moduleRef.get(SchedulerRegistrar);
    queue = fx.moduleRef.get<Queue>(getQueueToken(SCHEDULER_QUEUE.ingestion));
  });

  beforeEach(async () => {
    await fx.reset();
    jest.restoreAllMocks();
  });

  afterAll(() => fx.close());

  describe('registration', () => {
    it('**1. registers EVERY job this service owns, with its cron pattern**', async () => {
      // Derived from `jobsOwnedBy`, not a list repeated here — which is the
      // property under test. The registrar used to name its jobs literally, so
      // adding one to `SCHEDULED_JOBS` gave you a name `/platform/jobs`
      // expected, `checkStaleness` monitored, and BullMQ had never heard of:
      // a job that never runs, from the one edit nothing checked.
      //
      // A test that also listed them would have had the same blind spot.
      await registrar.onApplicationBootstrap();

      const repeats = await queue.getJobSchedulers();
      const byName = new Map(repeats.map((r) => [r.name, r]));
      const owned = jobsOwnedBy('ingestion');

      expect(owned.length).toBeGreaterThan(0);
      expect(owned.map((name) => [name, byName.get(name)?.pattern])).toEqual(
        owned.map((name) => [name, SCHEDULE_CRON[name]]),
      );
    });

    it('1b. and registers NOTHING another service owns', async () => {
      // The other half: iterating the whole table rather than this service's
      // slice would put auth's and ticket's schedules on ingestion's queue,
      // where their processor throws for every tick.
      await registrar.onApplicationBootstrap();

      const registered = (await queue.getJobSchedulers()).map((r) => r.name);
      const foreign = Object.values(SCHEDULED_JOBS).filter(
        (name) => !jobsOwnedBy('ingestion').includes(name),
      );

      expect(foreign.length).toBeGreaterThan(0);
      expect(
        registered.filter((name) => foreign.includes(name as never)),
      ).toEqual([]);
    });

    it('2. **restarting does not create a duplicate schedule**', async () => {
      // The redeploy bug, and it compounds silently: without a stable `jobId`
      // every deploy adds another repeat entry for the same cron, so the job
      // begins running twice, then three times, then once per deploy this
      // month — with no error anywhere, because each run individually succeeds.
      await registrar.onApplicationBootstrap();
      await registrar.onApplicationBootstrap();
      await registrar.onApplicationBootstrap();

      const repeats = await queue.getJobSchedulers();
      const owned = jobsOwnedBy('ingestion');

      expect(repeats).toHaveLength(owned.length);
      // Keyed by the id we chose, not by a hash of the options — which is what
      // makes a CHANGED cron an update rather than a second schedule.
      //
      // Derived from `jobsOwnedBy` rather than listed: a literal list here
      // would keep passing while a newly added job went unregistered, which is
      // the failure this whole file is about.
      expect(repeats.map((r) => r.key).sort(compareAlphabetically)).toEqual(
        owned.map(repeatJobId).sort(compareAlphabetically),
      );
    });

    it('2b. **changing a cron REPLACES the schedule rather than adding one**', async () => {
      // The failure mode the explicit id buys. With a hash-derived key, editing
      // a pattern leaves the old entry live and adds a second — so the job runs
      // on both schedules, and nothing anywhere says so.
      await registrar.onApplicationBootstrap();

      await queue.upsertJobScheduler(
        repeatJobId(SCHEDULED_JOBS.LEDGER_DAILY),
        { pattern: '30 5 * * *' },
        { name: SCHEDULED_JOBS.LEDGER_DAILY, data: {} },
      );

      const repeats = await queue.getJobSchedulers();
      const daily = repeats.filter(
        (r) => r.key === repeatJobId(SCHEDULED_JOBS.LEDGER_DAILY),
      );

      expect(repeats).toHaveLength(jobsOwnedBy('ingestion').length);
      expect(daily).toHaveLength(1);
      expect(daily[0].pattern).toBe('30 5 * * *');
    });

    it('3. **uses a job id BullMQ will accept** — no colons', async () => {
      // BullMQ uses `:` as its own Redis key delimiter and rejects a custom id
      // containing one. The failure surfaces as "the schedule silently did not
      // register", which is indistinguishable from never having written the
      // scheduler at all — the exact bug this file exists about.
      for (const name of Object.values(SCHEDULED_JOBS)) {
        expect(repeatJobId(name)).not.toContain(':');
      }

      await registrar.onApplicationBootstrap();
      expect(await queue.getJobSchedulers()).not.toHaveLength(0);
    });

    it('4. a Redis failure at registration does not stop the service booting', async () => {
      // A service that will not start because Redis blinked is a strictly
      // larger blast radius than one whose schedule is missing — and the
      // staleness alert is what catches the latter.
      jest
        .spyOn(queue, 'upsertJobScheduler')
        .mockRejectedValue(new Error('redis is unreachable'));

      await expect(registrar.onApplicationBootstrap()).resolves.toBeUndefined();
      // And nothing was registered — otherwise this would pass against a
      // registrar that quietly ignored the injected failure.
      jest.restoreAllMocks();
      expect(await queue.getJobSchedulers()).toHaveLength(0);
    });
  });

  describe('the daily SEQUENCE — the constraint that is unrecoverable if reversed', () => {
    it('5. **runs projection → rollup → flags, in that order**', async () => {
      // Not a preference. `ChunkUsageProjection` reads the retrieved/cited chunk
      // id arrays on `ai_generations`, which ledger retention will eventually
      // drop; anything scheduled after retention reads nothing, permanently.
      // And `UNRETRIEVED`/`UNCITED` are computed from the counters the
      // projection writes, so flags first are flags against yesterday.
      const order: string[] = [];

      jest
        .spyOn(fx.moduleRef.get(ChunkUsageProjection), 'project')
        .mockImplementation(() => {
          order.push('projection');

          return Promise.resolve(0);
        });
      jest
        .spyOn(fx.moduleRef.get(AiGenerationRollupJob), 'run')
        .mockImplementation(() => {
          order.push('rollup');

          return Promise.resolve({ tenants: 0, rows: 0 });
        });
      jest
        .spyOn(fx.moduleRef.get(DocumentFlagWriter), 'detect')
        .mockImplementation(() => {
          order.push('flags');

          return Promise.resolve(0);
        });

      await runJob(SCHEDULED_JOBS.LEDGER_DAILY);

      // `flags` may be absent when no tenant has documents; the ORDER of what
      // did run is the assertion.
      expect(order.slice(0, 2)).toEqual(['projection', 'rollup']);
      expect(order.indexOf('projection')).toBeLessThan(order.indexOf('rollup'));
    });

    it('6. **a step that throws does not prevent the ones after it**', async () => {
      // One bad tenant's projection must not cost that night's rollup as well.
      // A sequence that aborted on the first error would turn a small fault
      // into a missing day.
      //
      // **`step()` swallows, and that is the mechanism.** It catches and logs
      // rather than rethrowing, so `daily()` reaches every step whatever the
      // one before it did. The cost is that a later step reads whatever the
      // failed one left — `document-flags` computes `UNRETRIEVED` from counters
      // the projection may not have written this run. The cursor keeps those
      // counters stale rather than wrong: a failed projection leaves it in
      // place and the next run covers the gap, however long the outage.
      const rollup = jest
        .spyOn(fx.moduleRef.get(AiGenerationRollupJob), 'run')
        .mockResolvedValue({ tenants: 0, rows: 0 });

      jest
        .spyOn(fx.moduleRef.get(ChunkUsageProjection), 'project')
        .mockRejectedValue(new Error('projection exploded'));

      await expect(
        runJob(SCHEDULED_JOBS.LEDGER_DAILY),
      ).resolves.toBeUndefined();
      expect(rollup).toHaveBeenCalled();
    });

    it('**6b. a later step throwing does not disturb the projection cursor**', async () => {
      // The cursor and the counters are written in ONE transaction, so nothing
      // downstream can move them — and because `step()` swallows, "downstream"
      // includes a step that throws. Two runs: the cursor advances on each and
      // never rewinds, which is what makes a failed night recoverable rather
      // than a hole.
      jest
        .spyOn(fx.moduleRef.get(AiGenerationRollupJob), 'run')
        .mockResolvedValue({ tenants: 0, rows: 0 });
      jest
        .spyOn(fx.moduleRef.get(DocumentFlagWriter), 'detect')
        .mockRejectedValue(new Error('flags exploded'));

      // The nightly path reads its lower bound from this row and refuses
      // without it; the backfill is what seeds it.
      await fx.prisma.projectionCursor.create({
        data: {
          name: 'chunk-usage-projection',
          until: new Date(Date.now() - 3_600_000),
        },
      });

      await expect(
        runJob(SCHEDULED_JOBS.LEDGER_DAILY),
      ).resolves.toBeUndefined();

      const first = await fx.prisma.projectionCursor.findUniqueOrThrow({
        where: { name: 'chunk-usage-projection' },
      });

      const secondRunStartedAt = Date.now();

      await expect(
        runJob(SCHEDULED_JOBS.LEDGER_DAILY),
      ).resolves.toBeUndefined();

      const second = await fx.prisma.projectionCursor.findUniqueOrThrow({
        where: { name: 'chunk-usage-projection' },
      });

      // **Strictly after the second run STARTED, not merely `>=` the first.**
      // A cursor that stopped moving — the regression this test is named for —
      // leaves `second` equal to `first`, which `>=` accepts. Pinning it to the
      // second run's own clock is what makes the assertion about that run.
      expect(second.until.getTime()).toBeGreaterThan(first.until.getTime());
      expect(second.until.getTime()).toBeGreaterThan(
        secondRunStartedAt - PROJECTION_LAG_MS - 1_000,
      );
    });

    it('7. asks the rollup for a TRAILING window, not just yesterday', async () => {
      // What makes ONE 02:00 UTC schedule correct for tenants in every
      // timezone: a tenant whose local day closes after 02:00 UTC is picked up
      // by the next run. Narrow this to a single day and the schedule silently
      // starts losing the last day for every tenant east of UTC.
      const rollup = jest
        .spyOn(fx.moduleRef.get(AiGenerationRollupJob), 'run')
        .mockResolvedValue({ tenants: 0, rows: 0 });
      jest
        .spyOn(fx.moduleRef.get(ChunkUsageProjection), 'project')
        .mockResolvedValue(0);

      await runJob(SCHEDULED_JOBS.LEDGER_DAILY);

      const [, days] = rollup.mock.calls[0];
      expect(days).toBeGreaterThan(1);
    });
  });

  describe('the daily sequence BY HAND (`/platform/jobs/ledger-daily/run`)', () => {
    const SUPER_ADMIN = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
    const caller = () =>
      packRequestContext({
        sub: SUPER_ADMIN,
        organizationId: null,
        isSuperAdmin: true,
        departmentIds: [],
        permissionCodes: [],
        isEmailVerified: true,
        ip: '203.0.113.7',
        userAgent: 'jest',
      });
    const runByHand = () =>
      fx.moduleRef
        .get(AiLedgerGrpcController)
        .runAiRollup({ reason: 'Nightly run missed' }, caller());

    it('7d. a run by hand records who, why and what it counted', async () => {
      const record = jest.spyOn(fx.moduleRef.get(AuditPublisher), 'record');

      const answer = await runByHand();

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ sub: SUPER_ADMIN }),
        {
          action: AuditAction.PLATFORM_JOB_RUN,
          resourceType: AuditResourceType.JOB,
          resourceId: null,
          organizationId: null,
          metadata: {
            jobName: SCHEDULED_JOBS.LEDGER_DAILY,
            reason: 'Nightly run missed',
            tenants: answer.tenants,
            rows: answer.rows,
          },
        },
      );
      record.mockRestore();
    });

    it('7e. a backfill records the range', async () => {
      const record = jest.spyOn(fx.moduleRef.get(AuditPublisher), 'record');

      await fx.moduleRef
        .get(AiLedgerGrpcController)
        .runAiRollup(
          { from: '2026-10-01', to: '2026-10-02', reason: 'Fix it' },
          caller(),
        );

      expect(record.mock.calls[0][1]).toMatchObject({
        action: AuditAction.PLATFORM_JOB_BACKFILLED,
        metadata: { from: '2026-10-01', to: '2026-10-02', reason: 'Fix it' },
      });
      record.mockRestore();
    });

    it('**7b. runs the whole sequence, seeding the projection cursor a fresh database lacks**', async () => {
      // The schedule's run refuses without a cursor (seeding it resets every
      // counter); an operator's run is the deliberate command that may.
      const tenant = buildTenant();
      const document = await createDocument(fx.prisma, tenant, {
        status: DocumentStatus.INDEXED,
      });
      await createChunks(fx.prisma, document, 2);

      await expect(runByHand()).resolves.toEqual(
        expect.objectContaining({ tenants: expect.any(Number) }),
      );

      expect(
        await fx.prisma.projectionCursor.findUnique({
          where: { name: 'chunk-usage-projection' },
        }),
      ).not.toBeNull();
      // The flag writer ran: an indexed document nobody's question reached.
      expect(
        await fx.prisma.documentFlag.findMany({
          where: { documentId: document.id },
          select: { flagType: true },
        }),
      ).toEqual([{ flagType: DocumentFlagType.UNRETRIEVED }]);
    });

    it('7c. **names a failed step** rather than reporting success', async () => {
      jest
        .spyOn(fx.moduleRef.get(DocumentFlagWriter), 'detect')
        .mockRejectedValue(new Error('flags exploded'));
      await createDocument(fx.prisma, buildTenant(), {
        status: DocumentStatus.INDEXED,
      });

      await expect(runByHand()).rejects.toMatchObject({
        message: 'ledger.daily ran, and these steps failed: document-flags',
      });
    });
  });

  describe('the hourly sequence', () => {
    it('8. sweeps discarded drafts, then reconciles quota', async () => {
      const sweep = jest
        .spyOn(fx.moduleRef.get(DiscardedDraftSweep), 'sweep')
        .mockResolvedValue(0);
      const reconcile = jest
        .spyOn(fx.moduleRef.get(QuotaReconciliationJob), 'reconcileAll')
        .mockResolvedValue(0);

      await runJob(SCHEDULED_JOBS.LEDGER_HOURLY);

      expect(sweep).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('9. **calls reconcileAll with NO cycle argument**', async () => {
      // The signature is the fix. `reconcileAll(cycleStart)` applied one date to
      // every tenant, writing each corrected counter under a Redis key the gate
      // never reads — reconciliation that reported success and corrected
      // nothing. A scheduler passing "now" would have shipped exactly that.
      jest
        .spyOn(fx.moduleRef.get(DiscardedDraftSweep), 'sweep')
        .mockResolvedValue(0);
      const reconcile = jest
        .spyOn(fx.moduleRef.get(QuotaReconciliationJob), 'reconcileAll')
        .mockResolvedValue(0);

      await runJob(SCHEDULED_JOBS.LEDGER_HOURLY);

      expect(reconcile).toHaveBeenCalledWith();
    });

    it('10. a failing sweep does not prevent reconciliation', async () => {
      jest
        .spyOn(fx.moduleRef.get(DiscardedDraftSweep), 'sweep')
        .mockRejectedValue(new Error('sweep exploded'));
      const reconcile = jest
        .spyOn(fx.moduleRef.get(QuotaReconciliationJob), 'reconcileAll')
        .mockResolvedValue(0);

      await expect(
        runJob(SCHEDULED_JOBS.LEDGER_HOURLY),
      ).resolves.toBeUndefined();
      expect(reconcile).toHaveBeenCalled();
    });
  });

  describe('unknown job names', () => {
    it('11. **an unknown job FAILS rather than reporting success**', async () => {
      // This asserted `resolves.toBeUndefined()`, on the reasoning that
      // throwing would retry forever and bury the real jobs. The retry fear is
      // handled by the repeat entry's `attempts: 3`; what returning actually
      // bought was BullMQ recording SUCCESS for work nobody did.
      //
      // That is how the shared queue lost runs silently: every service received
      // its neighbors' jobs, ignored them, and completed them.
      const projection = jest.spyOn(
        fx.moduleRef.get(ChunkUsageProjection),
        'project',
      );

      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      await expect(runJob('ledger-weekly-from-2024')).rejects.toThrow(
        "Unknown scheduled job 'ledger-weekly-from-2024'",
      );
      expect(error).toHaveBeenCalledWith(
        "Unknown scheduled job 'ledger-weekly-from-2024'",
      );
      error.mockRestore();
      expect(projection).not.toHaveBeenCalled();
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
    it('13. a tracked run writes a row readable through this service’s Prisma', async () => {
      const recorder = fx.moduleRef.get(JobRunRecorder);

      await recorder.track('invitations-expiry', () => Promise.resolve(null));

      const row = await fx.prisma.jobRun.findUniqueOrThrow({
        where: { jobName: 'invitations-expiry' },
      });
      expect(row.lastSucceededAt).not.toBeNull();
    });

    it('14. and JobHealthService reads back what the recorder wrote', async () => {
      // Both classes must be bound to the SAME delegate. Binding them to
      // different ones would compile and would silently produce a health page
      // that never showed the rows being written.
      const recorder = fx.moduleRef.get(JobRunRecorder);
      const health = fx.moduleRef.get(JobHealthService);

      await recorder.track('invitations-expiry', () => Promise.resolve(null));

      expect((await health.list()).map((row) => row.jobName)).toContain(
        'invitations-expiry',
      );
    });
  });
});
