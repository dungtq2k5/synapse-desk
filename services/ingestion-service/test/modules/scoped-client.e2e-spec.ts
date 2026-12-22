import { randomUUID } from 'node:crypto';
import { LIMIT_ALERT_DIMENSIONS, systemContext } from '@synapsedesk/contracts';
import { TENANT_RULES } from '../../src/modules/prisma/prisma.service';
import { IngestionGenerationStore } from '../../src/modules/limit-alerts/generation.store';
import { E2eFixture, bootstrapE2eTest } from '../utils';

/**
 * **Every tenant rule, held on its own.** Each service path loads the document
 * through the scoped client first and refuses there, so a rule behind it (a
 * department link's, a chunk's) is reached by no path the tenant probe calls.
 * Here each tenant-owned model is read directly, as A and as B, over one row of
 * each.
 */
describe('Every tenant rule of the scoped client (e2e)', () => {
  let fx: E2eFixture;
  const A = randomUUID();
  const B = randomUUID();

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  afterAll(async () => fx.close());

  beforeEach(async () => fx.reset());

  /** One of each tenant-owned row for `organizationId`, unscoped. */
  const seed = async (organizationId: string) => {
    const db = fx.prisma;
    const day = new Date('2026-12-01T00:00:00Z');
    const document = await db.document.create({
      data: {
        organizationId,
        createdById: randomUUID(),
        title: 'Handbook',
        fileUrl: `organizations/${organizationId}/h.pdf`,
        fileType: 'pdf',
        fileSizeBytes: BigInt(1),
        fileHash: randomUUID(),
      },
    });
    await db.departmentDocument.create({
      data: { documentId: document.id, departmentId: randomUUID() },
    });
    const chunk = (chunkIndex: number) =>
      db.documentChunk.create({
        data: {
          documentId: document.id,
          chunkIndex,
          contentText: 'Text',
          tokenCount: 1,
          organizationId,
        },
      });
    const [first, second] = [await chunk(0), await chunk(1)];
    await db.ingestionJob.create({
      data: {
        organizationId,
        documentId: document.id,
        bullmqJobId: randomUUID(),
      },
    });
    await db.documentFlag.create({
      data: {
        organizationId,
        documentId: document.id,
        flagType: 'OUTDATED',
        detail: 'Old',
      },
    });
    await db.conflictVerdict.create({
      data: {
        organizationId,
        chunkId: first.id,
        otherChunkId: second.id,
        conflicting: false,
        confidence: 0.5,
        detail: 'No',
      },
    });
    await db.aiGeneration.create({
      data: { organizationId, purpose: 'DRAFT', modelName: 'm' },
    });
    await db.aiGenerationDailyStat.create({
      data: { organizationId, day, purpose: 'DRAFT', modelName: 'm' },
    });
    await db.aiTranscription.create({
      data: {
        organizationId,
        userId: randomUUID(),
        surface: 'ASK',
        durationMs: 1_000,
        language: 'en',
      },
    });
    await db.limitAlertGeneration.create({
      data: { organizationId, dimension: LIMIT_ALERT_DIMENSIONS[0] },
    });
  };

  /** The delegate of each model with a tenant rule, and its rows per tenant. */
  const MODELS = {
    Document: ['document', 1],
    DepartmentDocument: ['departmentDocument', 1],
    DocumentChunk: ['documentChunk', 2],
    IngestionJob: ['ingestionJob', 1],
    DocumentFlag: ['documentFlag', 1],
    ConflictVerdict: ['conflictVerdict', 1],
    AiGeneration: ['aiGeneration', 1],
    AiGenerationDailyStat: ['aiGenerationDailyStat', 1],
    AiTranscription: ['aiTranscription', 1],
    LimitAlertGeneration: ['limitAlertGeneration', 1],
  } as const;

  type Counter = { count: () => Promise<number> };
  const count = (organizationId: string, model: keyof typeof MODELS) =>
    (
      fx.prisma.scoped(systemContext(organizationId)) as unknown as Record<
        string,
        Counter
      >
    )[MODELS[model][0]].count();

  it('every model with a tenant rule has a row here', () => {
    const ruled = Object.entries(TENANT_RULES)
      .filter(([, rule]) => rule.kind !== 'none')
      .map(([model]) => model)
      .sort();

    expect(ruled).toEqual(Object.keys(MODELS).sort());
  });

  it.each(Object.keys(MODELS) as (keyof typeof MODELS)[])(
    '**%s**: each tenant reads its own rows and none of the other’s',
    async (model) => {
      await seed(A);
      await seed(B);

      await expect(count(A, model)).resolves.toBe(MODELS[model][1]);
      await expect(count(B, model)).resolves.toBe(MODELS[model][1]);
    },
  );
});

/**
 * The durable half of the limit alarm: after an alarm clears, the next
 * crossing's alert carries a new generation, so its event id differs and
 * JetStream's dedupe doesn't drop it as the old alert.
 */
describe('The limit-alert generation store (e2e)', () => {
  let fx: E2eFixture;
  let store: IngestionGenerationStore;
  const [first, second] = LIMIT_ALERT_DIMENSIONS;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    store = new IngestionGenerationStore(fx.prisma);
  });

  afterAll(async () => fx.close());

  beforeEach(async () => fx.reset());

  it('**starts at 0, and each bump is the next generation**', async () => {
    const org = randomUUID();

    await expect(store.read(org, first)).resolves.toBe(0);
    await expect(store.bump(org, first)).resolves.toBe(1);
    await expect(store.bump(org, first)).resolves.toBe(2);
    await expect(store.read(org, first)).resolves.toBe(2);
  });

  it('**is kept per tenant and per dimension**', async () => {
    const [org, other] = [randomUUID(), randomUUID()];

    await store.bump(org, first);
    await store.bump(org, first);

    await expect(store.read(other, first)).resolves.toBe(0);
    if (second) await expect(store.read(org, second)).resolves.toBe(0);
    await expect(store.bump(other, first)).resolves.toBe(1);
  });
});
