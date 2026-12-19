/**
 * @file The steps that need a third party — indexing, retrieval, and the quota
 * threshold.
 *
 * **Separated from the journey, and §9's check 1 is why.** That check stops a
 * service and requires the journey to go red. If these steps were in the same
 * file, a red could equally mean an expired key, a rate limit or a dropped
 * connection — and **a check whose signal is ambiguous is not a check**.
 *
 * **Step 8 is here too, which corrects the plan.** The doc grouped the quota
 * threshold with the third-party-free steps, but the counter is driven by
 * `RecordGeneration`, and the only honest producer of one is an actual AI
 * generation. The harness could call that RPC directly — and calling it
 * directly is precisely the hand-rolled-publisher shape §1 rejects for step 6.
 * So it belongs on this side of the line.
 *
 * **Skipped, never failed, when the key is absent.** "Skipped: GEMINI_API_KEY is
 * unset" is information; a red step is a false report that something is broken.
 */

import { ConfigService } from '@nestjs/config';
import {
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  NOTIFICATION_TYPES,
  quotaCounterKey,
  SCHEDULED_JOBS,
  SCHEDULER_QUEUE,
} from '@synapsedesk/contracts';
import { Queue, QueueEvents } from 'bullmq';
import Redis from 'ioredis';
import { config } from 'dotenv';
import { GeminiEmbeddingClient } from '../../../services/ingestion-service/src/modules/embeddings/gemini-embedding.client';
import { Session, expectOk } from '../utils/client';
import { authDb, ingestionDb, notificationDb } from '../utils/db';
import { DEMO_PASSWORD, manifest, seededActors } from '../utils/seeded-actor';
import { startService, stopService } from '../utils/stack';
import { REPO_ROOT } from '../utils/services';

/**
 * The AI key, or `undefined` when the AI dependency isn't configured at all.
 *
 * Read from `ingestion-service`'s own `.env` rather than `process.env`, because
 * that is where the running service reads it from — a harness that checked its
 * own environment would skip on a machine where the services are perfectly
 * configured, and run on one where they are not.
 */
function geminiApiKey(): string | undefined {
  const parsed = config({
    path: `${REPO_ROOT}/services/ingestion-service/.env`,
    processEnv: {},
  });

  return parsed.parsed?.GEMINI_API_KEY || undefined;
}

const apiKey = geminiApiKey();
const describeAi = apiKey ? describe : describe.skip;

describeAi('The AI journey (needs GEMINI_API_KEY and network)', () => {
  const INGESTION = '@synapsedesk/ingestion-service';
  const auth = authDb();
  const ingestion = ingestionDb();
  // rag-service's Redis: the outbox, the counter and ingestion's job queue
  // all live in its one database.
  const ragEnv = config({
    path: `${REPO_ROOT}/services/rag-service/.env`,
    processEnv: {},
  }).parsed;
  const redisUrl = ragEnv?.REDIS_URL;
  if (!redisUrl) throw new Error('No REDIS_URL in services/rag-service/.env');
  const redisDb = Number(ragEnv?.REDIS_DB ?? 0);
  const redis = new Redis(redisUrl, { db: redisDb });

  afterAll(async () => {
    redis.disconnect();
    await auth.$disconnect();
    await ingestion.$disconnect();
  });

  /** The tenant's outbox entries' ids, once `done` holds for them. */
  const waitForOutbox = async (
    organizationId: string,
    done: (ids: string[]) => boolean,
    timeoutMs = 30_000,
  ): Promise<string[]> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const entries = await redis.hgetall('ai-outbox:entries');
      const ids = Object.entries(entries)
        .filter(
          ([, stored]) =>
            (JSON.parse(stored) as { entry: { organization_id: string } }).entry
              .organization_id === organizationId,
        )
        .map(([id]) => id);
      if (done(ids)) return ids;
      if (Date.now() > deadline) {
        throw new Error(
          `The outbox never reached the expected state; it holds ${JSON.stringify(ids)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  };

  /** ingestion-service's hourly ledger job, now, through its own queue. */
  const runLedgerHourly = async (): Promise<void> => {
    const connection = { url: redisUrl, db: redisDb };
    const queue = new Queue(SCHEDULER_QUEUE.ingestion, { connection });
    const events = new QueueEvents(SCHEDULER_QUEUE.ingestion, { connection });
    try {
      await events.waitUntilReady();
      const job = await queue.add(SCHEDULED_JOBS.LEDGER_HOURLY, {});
      await job.waitUntilFinished(events, 120_000);
    } finally {
      await events.close();
      await queue.close();
    }
  };

  // The real provider, not a fake of it: a unit test can pin the request's
  // shape, but only the real model can say how many vectors that shape gets
  // back. A string list once came back as ONE vector for the whole batch.
  it('embeds a batch as one vector per text, each of the collection size', async () => {
    const client = new GeminiEmbeddingClient(
      new ConfigService({ GEMINI_API_KEY: apiKey }),
    );
    const texts = [
      'How do I reset my password?',
      'Refunds are issued within five business days.',
      'The API rate limit is 600 requests per minute.',
    ];

    // The count is the chunker's on a real chunk; any value serves the
    // vectors this row is about.
    const { vectors } = await client.embedBatch(
      texts.map((text) => ({ text, tokenCount: 12 })),
      EMBEDDING_MODEL,
    );

    expect(vectors).toHaveLength(texts.length);
    for (const vector of vectors) {
      expect(vector).toHaveLength(EMBEDDING_DIMENSION);
    }
  });

  it('**a generation made while the ledger is down reaches it once the ledger is back, exactly once, and reconciliation never lowers the counter below it**', async () => {
    const [tenant] = manifest().tenants;
    const { admin } = await seededActors();
    const session = new Session();
    expectOk(
      await session.post('/auth/login', {
        email: admin.email,
        password: DEMO_PASSWORD,
      }),
      `login as ${admin.email}`,
    );
    const { billingCycleStart } = await auth.organization.findUniqueOrThrow({
      where: { id: tenant.organizationId },
      select: { billingCycleStart: true },
    });
    const counterKey = quotaCounterKey(
      tenant.organizationId,
      billingCycleStart,
    );

    // rag-service learns the tenant's allowance from ingestion and caches it;
    // with ingestion down it serves that value for 10 minutes past its 60 s,
    // so one question first, while ingestion is up.
    expectOk(
      await session.post('/knowledge/ask', { message: 'What is SynapseDesk?' }),
      'ask while the ledger is up',
    );
    const before = await waitForOutbox(
      tenant.organizationId,
      (ids) => ids.length === 0,
    );

    // The ledger goes down; the question is still answered.
    await stopService(INGESTION);
    let waiting: string[];
    let counterBefore: bigint;
    try {
      expectOk(
        await session.post('/knowledge/ask', {
          message: 'How do I reset my password?',
        }),
        'ask while the ledger is down',
      );
      // Each spend the answer made waits in the outbox, its first send failed.
      waiting = await waitForOutbox(
        tenant.organizationId,
        (ids) => ids.length > before.length,
      );
      counterBefore = BigInt((await redis.get(counterKey)) ?? '0');
    } finally {
      await startService(INGESTION);
    }

    // Sent once the ledger answers again, and gone from the outbox.
    await waitForOutbox(
      tenant.organizationId,
      (ids) => ids.every((id) => !waiting.includes(id)),
      240_000,
    );
    const rows = await ingestion.aiGeneration.findMany({
      where: { id: { in: waiting } },
      select: { id: true, organizationId: true },
    });
    expect(rows.map((row) => row.id).sort()).toEqual([...waiting].sort());
    expect(new Set(rows.map((row) => row.organizationId))).toEqual(
      new Set([tenant.organizationId]),
    );

    // An hourly reconciliation, run now: the counter never drops below what
    // it held, nor below the ledger.
    await runLedgerHourly();
    const counterAfter = BigInt((await redis.get(counterKey)) ?? '0');
    const ledger = await ingestion.aiGeneration.aggregate({
      where: {
        organizationId: tenant.organizationId,
        createdAt: { gte: billingCycleStart },
        billed: true,
      },
      _sum: { estimatedCostMicros: true },
    });
    expect(counterAfter).toBeGreaterThanOrEqual(counterBefore);
    expect(counterAfter).toBeGreaterThanOrEqual(
      ledger._sum.estimatedCostMicros ?? 0n,
    );
  }, 600_000);

  /** The seeded admin, logged in; its tenant; the tenant's real cycle and budget. */
  const asAdmin = async () => {
    const [tenant] = manifest().tenants;
    const { admin } = await seededActors();
    const session = new Session();
    expectOk(
      await session.post('/auth/login', {
        email: admin.email,
        password: DEMO_PASSWORD,
      }),
      `login as ${admin.email}`,
    );
    const { billingCycleStart, monthlyAiTokenBudget } =
      await auth.organization.findUniqueOrThrow({
        where: { id: tenant.organizationId },
        select: { billingCycleStart: true, monthlyAiTokenBudget: true },
      });

    return {
      session,
      organizationId: tenant.organizationId,
      cycleStart: billingCycleStart,
      budget: monthlyAiTokenBudget,
      counterKey: quotaCounterKey(tenant.organizationId, billingCycleStart),
    };
  };
  const counterOf = async (key: string): Promise<bigint> =>
    BigInt((await redis.get(key)) ?? '0');

  it("**rag-service's spend reaches ingestion's counter, under the tenant's real billing cycle**", async () => {
    const { session, organizationId, cycleStart, counterKey } = await asAdmin();
    // The seeded tenant's cycle starts when it was created, so not at midnight
    // UTC on the 1st, the key rag-service used to charge.
    const monthStart = new Date(
      Date.UTC(cycleStart.getUTCFullYear(), cycleStart.getUTCMonth(), 1),
    );
    expect(cycleStart).not.toEqual(monthStart);
    const before = await counterOf(counterKey);
    const asked = new Date(Date.now() - 1_000);

    expectOk(
      await session.post('/knowledge/ask', {
        message: 'Can I change my plan?',
      }),
      'ask',
    );
    await waitForOutbox(organizationId, (ids) => ids.length === 0);

    const ledger = await ingestion.aiGeneration.aggregate({
      where: { organizationId, createdAt: { gte: asked }, billed: true },
      _sum: { estimatedCostMicros: true },
    });
    const charged = ledger._sum.estimatedCostMicros ?? 0n;
    expect(charged).toBeGreaterThan(0n);
    expect((await counterOf(counterKey)) - before).toBe(charged);
    expect(
      await redis.exists(quotaCounterKey(organizationId, monthStart)),
    ).toBe(0);
  }, 300_000);

  it('**8. rag-service spend that crosses 80% of the budget notifies the admin once, and a second answer does not again**', async () => {
    const { session, organizationId, budget, counterKey } = await asAdmin();
    // An earlier run's alert for this cycle is still in notification-service's
    // database, which the harness doesn't reset, and its durable guard would
    // refuse the same alert again. Gone first, so what's counted is this row's.
    const notifications = notificationDb();
    try {
      await notifications.notification.deleteMany({
        where: { organizationId, type: NOTIFICATION_TYPES.quotaThreshold },
      });
    } finally {
      await notifications.$disconnect();
    }
    // One micro short of 80%: the next answer crosses it.
    await redis.set(counterKey, String((budget * 80n) / 100n - 1n));
    const quotaAlerts = async () => {
      const feed = await session.get<{
        items: { type: string; data: { threshold?: number } }[];
      }>('/notifications');
      return (feed.body.data?.items ?? []).filter(
        (item) => item.type === NOTIFICATION_TYPES.quotaThreshold,
      );
    };
    const answer = async (message: string) => {
      const asked = new Date(Date.now() - 1_000);
      expectOk(await session.post('/knowledge/ask', { message }), 'ask');
      await waitForOutbox(organizationId, (ids) => ids.length === 0);
      return asked;
    };

    await answer('How do refunds work?');
    const deadline = Date.now() + 60_000;
    while ((await quotaAlerts()).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    expect((await quotaAlerts()).map((alert) => alert.data.threshold)).toEqual([
      80,
    ]);

    const second = await answer('And for annual plans?');
    // The check runs after the row commits; give it the time the first took.
    expect(
      await ingestion.aiGeneration.count({
        where: { organizationId, createdAt: { gte: second } },
      }),
    ).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect((await quotaAlerts()).map((alert) => alert.data.threshold)).toEqual([
      80,
    ]);
  }, 300_000);

  // Steps 4 and 5, a document uploaded and indexed and then asked about, are
  // `test/e2e-web/specs/knowledge-management.e2e-spec.ts`'s "three files, one
  // of each type, are indexed live; Ask then cites one", on the offline model
  // in CI.
});

// The `describe.skip` above reports these as skipped with the suite name saying
// why. A `describe` that vanished entirely would be indistinguishable from one
// nobody wrote, which is the shape this repository keeps finding: a guard that
// silently covers nothing.
