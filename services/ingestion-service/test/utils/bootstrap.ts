import { refuseRealProviders } from '@synapsedesk/testing/real-providers';
import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  CONFLICT_CHECK_QUEUE,
  INGESTION_QUEUE,
  SCHEDULER_QUEUE,
  SCOPE_FANOUT_QUEUE,
} from '@synapsedesk/contracts';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/modules/prisma/prisma.service';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';
import { EMBEDDING_CLIENT } from '../../src/modules/embeddings/embedding.contract';
import { FakeEmbeddingClient } from './fake-embedding.client';
import { IngestionWorker } from '../../src/modules/ingestion/ingestion.worker';
import { ConflictCheckWorker } from '../../src/modules/ingestion/conflict-check.worker';
import { ScopeFanoutProcessor } from '../../src/modules/ingestion/scope-fanout.processor';
import { SchedulerProcessor } from '../../src/modules/scheduler/scheduler.processor';

export type E2eFixture = {
  moduleRef: TestingModule;
  prisma: PrismaService;
  /** The substitute the pipeline embeds through. Assert against it. */
  embeddings: FakeEmbeddingClient;
  /** Empty every table. Call in `beforeEach`. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
};

/**
 * Boots the real ingestion-service wiring — real Prisma, real services, real
 * seeder — against the TEST database (see .env.test).
 *
 * Same shape as ticket-service's, and `reset()` is TRUNCATE for the same
 * reason: Domain C seeds no ROWS at all, only DDL, so every row in this
 * database belongs to a test and emptying all of them is exactly right.
 */
export async function bootstrapE2eTest(): Promise<E2eFixture> {
  // A developer's .env.test.local or shell can carry a real credential: refuse
  // to start, naming it, rather than reach the provider.
  refuseRealProviders();

  // The ONE provider replaced, and it has to be replaced before `compile()`
  // rather than after: the real client reads GEMINI_API_KEY in its
  // CONSTRUCTOR, so a test that overrode it later would already have failed
  // to build the container.
  const embeddings = new FakeEmbeddingClient();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(EMBEDDING_CLIENT)
    .useValue(embeddings)
    .compile();

  // A boot that throws below (a module-init hook, the seed, a worker that
  // never readies) still closes the module: its database, Redis and NATS
  // clients are open by then, and left open they keep Jest from exiting,
  // hanging the whole gate rather than failing the suite.
  try {
    const prisma = moduleRef.get(PrismaService);
    const seeder = moduleRef.get(DatabaseSeeder);

    // `compile()` alone does not fire `onModuleInit`, so nothing has connected.
    // `init()` runs the module lifecycle without binding a gRPC listener or a
    // NATS connection, neither of which most suites want.
    await moduleRef.init();

    // Explicit, rather than relying on OnApplicationBootstrap: SEED_ON_BOOTSTRAP
    // is false in .env.test precisely so there is ONE seeding path. This is what
    // applies `documents_org_hash_key` and the FTS index — skip it and the dedup
    // test passes on nothing, because the constraint it targets was never made.
    await seeder.seed();

    // Live workers, on queues shared by every suite in this run.
    //
    // `ScopeFanoutProcessor` and `IngestionWorker` are `@Processor`s, so booting
    // the app starts them consuming — and a job enqueued by one test is picked up
    // whenever the worker gets to it, which may be during the NEXT test or the
    // next FILE.
    //
    // That is how `documents.e2e-spec › restore un-flips the chunks` failed under
    // `--randomize` and passed in isolation: the delete had enqueued a fan-out
    // carrying `isDeleted: true`, the restore un-flipped the chunks, and then the
    // deferred job re-applied the stale scope. Identical in shape to the mock
    // leak found during hardening, and it needs the same rule — WORK must not escape its
    // test either.
    /**
     * The live WORKERS, stopped — the other half of the fix above.
     *
     * Obliterating the queues stops a leftover job from being *found*; it does
     * nothing about one already in flight, and pulling its Redis keys out from
     * under a running worker produces `Missing key for job … moveToFinished`
     * followed by whatever that job had already half-applied.
     *
     * That is what was left of the doc-18 flake: `documents.e2e › restore
     * un-flips the chunks` failing roughly one run in five, always with a
     * scope-fan-out job in the log. The suites that exercise the reconciler drive
     * `process()` explicitly — the same discipline every other job here follows —
     * so nothing needs a worker consuming in the background.
     */
    //
    // `SchedulerProcessor` joins them for the same reason and one more: its
    // repeat entries fire on a CRON, so a suite that happened to run across the
    // top of an hour would have the hourly sweep execute underneath it.
    for (const worker of [
      moduleRef.get(IngestionWorker),
      moduleRef.get(ScopeFanoutProcessor),
      moduleRef.get(ConflictCheckWorker),
      moduleRef.get(SchedulerProcessor),
    ]) {
      await worker.worker.waitUntilReady();
      await worker.worker.close();
    }

    const queues = [
      INGESTION_QUEUE,
      SCOPE_FANOUT_QUEUE,
      CONFLICT_CHECK_QUEUE,
      SCHEDULER_QUEUE.ingestion,
    ].map((name) => moduleRef.get<Queue>(getQueueToken(name)));

    const reset = async (): Promise<void> => {
      // BEFORE the truncate, and `obliterate` rather than `drain`: `drain` leaves
      // jobs that are already ACTIVE running, and an active job is exactly the
      // one about to write to the table this is emptying.
      await Promise.all(
        queues.map((queue) => queue.obliterate({ force: true })),
      );

      await prisma.$executeRawUnsafe(`
        TRUNCATE TABLE
          "document_flags",
          "document_chunks",
          "ingestion_jobs",
          "department_documents",
          "ai_generations",
          "ai_generation_daily_stats",
          "ai_transcriptions",
          -- No foreign key, so CASCADE never reaches it: a surviving row hands
          -- the next test a generation it didn't bump.
          "limit_alert_generations",
          -- The heartbeat. Not tenant data, but a row surviving into the next
          -- test carries its consecutive_failures with it.
          "job_runs",
          -- The projection cursor, for a sharper version of the same reason: a
          -- surviving row is a LOWER BOUND, so the next test's projection reads
          -- an interval that starts after its own fixtures and silently counts
          -- nothing. Measured — it turns a projection test into a no-op with no
          -- error anywhere.
          "projection_cursors",
          "documents"
        RESTART IDENTITY CASCADE;
      `);
    };

    const close = async (): Promise<void> => {
      await reset();
      await moduleRef.close();
    };

    return { moduleRef, prisma, embeddings, reset, close };
  } catch (error) {
    await moduleRef.close();
    throw error;
  }
}
