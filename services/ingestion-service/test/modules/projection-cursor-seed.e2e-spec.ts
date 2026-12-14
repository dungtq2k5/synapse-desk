import {
  AiGenerationPurpose,
  GENERATION_MODEL_BY_TIER,
  PROJECTION_LAG_MS,
} from '@synapsedesk/contracts';
import { bootstrapE2eTest, E2eFixture } from '../utils';
import { buildTenant, createChunks, createDocument } from '../factories';
import {
  ChunkUsageProjection,
  ProjectionCursorMissingError,
  seedCursorOnEmptyLedger,
} from '../../src/modules/scheduled/chunk-usage.projection';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';

/**
 * The schema step seeds the chunk-usage projection's cursor on a brand-new
 * database, so its nightly job starts green, and only there: a database with
 * anything to project or reset keeps `projection:backfill` as its one way in.
 */
describe('the projection cursor on a new database (e2e)', () => {
  let fx: E2eFixture;
  let seeder: DatabaseSeeder;
  let projection: ChunkUsageProjection;
  const tenant = buildTenant();
  const CURSOR = 'chunk-usage-projection';
  const nightly = () =>
    projection.project(new Date(Date.now() - PROJECTION_LAG_MS));
  const cursor = () =>
    fx.prisma.projectionCursor.findUnique({ where: { name: CURSOR } });

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    seeder = fx.moduleRef.get(DatabaseSeeder);
    projection = fx.moduleRef.get(ChunkUsageProjection);
  });
  beforeEach(() => fx.reset());
  afterAll(() => fx.close());

  it('**a fresh database gets the cursor, and the next nightly projection succeeds**', async () => {
    const before = Date.now() - PROJECTION_LAG_MS;

    await seeder.applySchemaObjects();

    const seeded = await cursor();
    expect(seeded).not.toBeNull();
    // What an empty ledger's backfill writes: the projection's upper bound.
    expect(seeded!.until.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(seeded!.until.getTime()).toBeLessThanOrEqual(
      Date.now() - PROJECTION_LAG_MS,
    );
    await expect(nightly()).resolves.toBe(0);
  });

  it('**a database with ledger rows and no cursor gets none**; the nightly step still refuses', async () => {
    await fx.prisma.aiGeneration.create({
      data: {
        organizationId: tenant.organizationId,
        purpose: AiGenerationPurpose.CHAT_ANSWER,
        modelName: GENERATION_MODEL_BY_TIER.FAST,
        promptTokens: 1,
        completionTokens: 1,
        estimatedCostMicros: 1n,
        retrievedChunkIds: [],
        citedChunkIds: [],
      },
    });

    await seeder.applySchemaObjects();

    expect(await cursor()).toBeNull();
    await expect(nightly()).rejects.toBeInstanceOf(
      ProjectionCursorMissingError,
    );
  });

  it('**chunk usage with no generations left counts as data too**: no cursor', async () => {
    const document = await createDocument(fx.prisma, tenant);
    await createChunks(fx.prisma, document, 1);
    await fx.prisma.documentChunk.updateMany({ data: { citationCount: 2 } });

    await seeder.applySchemaObjects();

    expect(await cursor()).toBeNull();
  });

  it('**an existing cursor is untouched**, and a second apply changes nothing', async () => {
    const until = new Date('2026-01-01T00:00:00Z');
    await fx.prisma.projectionCursor.create({ data: { name: CURSOR, until } });

    await seeder.applySchemaObjects();
    await seeder.applySchemaObjects();

    expect((await cursor())!.until).toEqual(until);
  });

  it('a fresh database seeded twice keeps its first cursor', async () => {
    await seeder.applySchemaObjects();
    const first = (await cursor())!.until;

    await seeder.applySchemaObjects();

    expect((await cursor())!.until).toEqual(first);
  });

  it('**two schema steps at once on a fresh database end with one cursor and no error**', async () => {
    // One init container per pod, on a scale-out or a rollout.
    await expect(
      Promise.all([seeder.applySchemaObjects(), seeder.applySchemaObjects()]),
    ).resolves.toBeDefined();

    expect(
      await fx.prisma.projectionCursor.count({ where: { name: CURSOR } }),
    ).toBe(1);
  });

  it('**a cursor that appears between the check and the write is no error**: the seed backs off', async () => {
    // Deterministic form of the race above: another pod's cursor already
    // exists, but this pod's check ran before it was written.
    const until = new Date('2026-01-01T00:00:00Z');
    await fx.prisma.projectionCursor.create({ data: { name: CURSOR, until } });
    const db = fx.prisma.unscoped('schema');
    const raced = new Proxy(db, {
      get: (target, key, receiver) =>
        key === 'projectionCursor'
          ? new Proxy(target.projectionCursor, {
              get: (cursors, method, inner) =>
                method === 'findUnique'
                  ? () => Promise.resolve(null)
                  : Reflect.get(cursors, method, inner),
            })
          : Reflect.get(target, key, receiver),
    });

    await expect(seedCursorOnEmptyLedger(raced)).resolves.toBe(false);
    expect((await cursor())!.until).toEqual(until);
  });
});
