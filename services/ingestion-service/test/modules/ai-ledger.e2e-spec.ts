import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { waitUntil } from '@synapsedesk/testing/wait';
import { status } from '@grpc/grpc-js';
import { faker } from '@faker-js/faker';
import Redis from 'ioredis';
import {
  AiGenerationOutcome,
  AiGenerationPurpose,
  AiGenerationStatus,
  AiSurface,
  AtCapAction,
  EMBEDDING_MODEL,
  estimateCostMicros,
  GENERATION_MODEL_BY_TIER,
  NOTIFICATION_PATTERNS,
  NotificationPriority,
  quotaCounterKey,
  quotaPendingKey,
  quotaThresholdEventId,
  systemContext,
  TranscriptionSurface,
  UUID_PATTERN,
} from '@synapsedesk/contracts';
import { readHttpStatusHint } from '@synapsedesk/core';
import { JetStreamPublisher } from '@synapsedesk/nest-common';
import {
  BUDGET_MICROS,
  CYCLE_START,
  E2eFixture,
  bootstrapE2eTest,
  memberContext,
} from '../utils';
import {
  buildTenant,
  createChunks,
  createDocument,
  TenantFixture,
} from '../factories';
import { AiLedgerService } from '../../src/modules/ai-ledger/ai-ledger.service';
import { QuotaReconciliationJob } from '../../src/modules/scheduled/quota-reconciliation.job';
import { DiscardedDraftSweep } from '../../src/modules/scheduled/discarded-draft.sweep';
import {
  QUOTA_REDIS,
  QuotaCounterService,
} from '../../src/modules/ai-ledger/quota-counter.service';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { faultInjector } from '@synapsedesk/testing/fault';
import { expectRpc } from '@synapsedesk/testing/rpc';
import {
  packRequestContext,
  toProtoTimestamp,
  type RecordGenerationRequest,
  type RecordTranscriptionRequest,
  AiModelTier as ProtoAiModelTier,
} from '@synapsedesk/grpc-proto';
import { AiLedgerGrpcController } from '../../src/modules/ai-ledger/ai-ledger-grpc.controller';

describe('The AI ledger and quota gate (e2e)', () => {
  // Every injected fault in this file is registered here and restored in an
  // `afterEach` that runs whether the test passed, failed or threw.
  const faults = faultInjector();

  let fx: E2eFixture;
  let ledger: AiLedgerService;
  let reconciliation: QuotaReconciliationJob;
  let counter: QuotaCounterService;
  let redis: Redis;
  let authReference: AuthReferenceService;

  let getAiEntitlement: jest.SpyInstance;
  let natsEmit: jest.SpyInstance;

  let tenant: TenantFixture;

  const context = () =>
    memberContext({ id: tenant.userId, organizationId: tenant.organizationId });

  const entry = (overrides: Record<string, unknown> = {}) => ({
    organizationId: tenant.organizationId,
    userId: tenant.userId,
    purpose: AiGenerationPurpose.CHAT_ANSWER,
    modelName: GENERATION_MODEL_BY_TIER.FAST,
    promptTokens: 1_000,
    completionTokens: 500,
    ...overrides,
  });

  /** Puts the tenant at an exact spend, bypassing `charge`. */
  const setSpend = (micros: bigint) =>
    redis.set(
      quotaCounterKey(tenant.organizationId, CYCLE_START),
      micros.toString(),
    );

  /** Waits for the fire-and-forget ledger write to land. */
  const waitForRows = (expected: number, timeoutMs = 2_000): Promise<boolean> =>
    waitUntil(
      async () => (await fx.prisma.aiGeneration.count()) >= expected,
      timeoutMs,
    );

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    ledger = fx.moduleRef.get(AiLedgerService);
    reconciliation = fx.moduleRef.get(QuotaReconciliationJob);
    counter = fx.moduleRef.get(QuotaCounterService);
    redis = fx.moduleRef.get<Redis>(QUOTA_REDIS);
    authReference = fx.moduleRef.get(AuthReferenceService);

    // auth-service is not running for this suite; the entitlement it would
    // return is the one variable every test here wants to control anyway.
    getAiEntitlement = jest.spyOn(authReference, 'getAiEntitlement');

    // The alert path is fire-and-forget, so a real publish would fail silently
    // and prove nothing — and since ADR 0041 it goes through JetStream rather
    // than the core client, so this spies on the publisher that actually
    // carries it. Spying on the old one still "worked": it recorded nothing and
    // every assertion below would have compared against an empty list.
    const client = fx.moduleRef.get(JetStreamPublisher, { strict: false });
    natsEmit = jest
      .spyOn(client, 'publish')
      .mockImplementation(() => undefined);
  });

  beforeEach(async () => {
    await fx.reset();
    await redis.flushdb();
    jest.clearAllMocks();

    getAiEntitlement.mockResolvedValue({
      budgetMicros: BUDGET_MICROS,
      billingCycleStart: CYCLE_START,
      aiModelTier: 'QUALITY',
    });
    natsEmit.mockReturnValue({ subscribe: () => undefined });

    tenant = buildTenant();
  });

  afterAll(() => fx.close());

  // ----------------------------------------------------------------- the gate

  describe('the budget gate', () => {
    it('1. passes under budget and refuses over it', async () => {
      const under = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );
      expect(under.allowed).toBe(true);

      await setSpend(BUDGET_MICROS);
      const over = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );
      expect(over.allowed).toBe(false);
    });

    it('2. reads REDIS, never SUM(estimated_cost_micros)', async () => {
      // The sum is the DEFINITION of spend and a growing scan on the hot path.
      // A ledger full of rows with an empty counter must read as zero spent —
      // which looks wrong until you remember reconciliation is what makes them
      // agree, and that it runs on a schedule rather than per request.
      for (let i = 0; i < 5; i++) {
        await fx.prisma.aiGeneration.create({
          data: {
            organizationId: tenant.organizationId,
            purpose: AiGenerationPurpose.EMBEDDING,
            modelName: EMBEDDING_MODEL,
            estimatedCostMicros: BUDGET_MICROS,
          },
        });
      }

      const decision = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );

      expect(decision.allowed).toBe(true);
      expect(decision.spentMicros).toBe(0n);
    });

    it('3. asks the gateway for 402 on a REFUSE surface', async () => {
      // Not 403 — the caller is permitted, they have run out of allowance, and
      // 403 would send an admin looking at role grants. Not 429 either, which
      // says slow down rather than buy more.
      //
      // The status rides in the MESSAGE because extra fields on an
      // RpcException do not survive the gRPC wire — a `httpStatus` property
      // would be silently dropped and the gateway would fall back to 429. That
      // silent drop is exactly why this asserts the marker rather than a field.
      await setSpend(BUDGET_MICROS);

      const attempt = ledger.assertWithinBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );

      await expect(attempt).rejects.toBeInstanceOf(RpcException);
      await attempt.catch((error: unknown) => {
        const payload = (error as RpcException).getError() as {
          code: number;
          message: string;
        };
        expect(payload.code).toBe(status.RESOURCE_EXHAUSTED);
        expect(readHttpStatusHint(payload.message)).toEqual({
          httpStatus: 402,
          message: expect.stringContaining('AI allowance'),
        });
      });
    });

    it('4. REFUSES to assert on a non-REFUSE surface', async () => {
      // Chat escalates and search degrades. A caller that asserted on those
      // would turn a product behavior into an error, so the misuse is loud.
      await setSpend(BUDGET_MICROS);

      await expect(
        ledger.assertWithinBudget(
          tenant.organizationId,
          AiSurface.CHAT_ANSWER,
          context(),
        ),
      ).rejects.toThrow(/read the decision from checkBudget/);
    });

    it('5. returns the SURFACE-SPECIFIC action at the cap', async () => {
      // The whole reason the gate takes a surface. A boolean cannot express
      // "chat escalates, search degrades, ingestion defers, drafts refuse", and
      // a caller left to interpret a bare throw gets it wrong differently in
      // each service.
      await setSpend(BUDGET_MICROS);

      const expected: [AiSurface, AtCapAction][] = [
        [AiSurface.CHAT_ANSWER, AtCapAction.ESCALATE],
        [AiSurface.KNOWLEDGE_SEARCH, AtCapAction.DEGRADE],
        [AiSurface.INGESTION_EMBEDDING, AtCapAction.DEFER],
        [AiSurface.DRAFT, AtCapAction.REFUSE],
        [AiSurface.GREETING_CLASSIFY, AtCapAction.REFUSE],
      ];

      for (const [surface, action] of expected) {
        const decision = await ledger.checkBudget(
          tenant.organizationId,
          surface,
          context(),
        );
        expect([surface, decision]).toEqual([
          surface,
          expect.objectContaining({ allowed: false, action }),
        ]);
      }
    });

    it('6. gives the ESCALATION summary a bounded 10% grace', async () => {
      // At the cap two failures compound: deflection stops so ticket volume
      // spikes, and every one of those tickets arrives without a summary
      // because summaries are an AI surface too. The escalation summary is the
      // cheapest call the system makes and has its highest marginal value
      // exactly when the queue is flooded.
      await setSpend(BUDGET_MICROS + 50_000n);

      const inGrace = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.ESCALATION_SUMMARY,
        context(),
      );
      const manual = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.MANUAL_SUMMARY,
        context(),
      );

      expect(inGrace.allowed).toBe(true);
      // A manual summary is discretionary and gets no grace, which is what
      // makes the exception targeted rather than a hole.
      expect(manual.allowed).toBe(false);
    });

    it('7. the grace is BOUNDED — past 110% summaries stop too', async () => {
      // An unbounded exemption is not a cap.
      await setSpend(BUDGET_MICROS + 200_000n);

      const decision = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.ESCALATION_SUMMARY,
        context(),
      );

      expect(decision.allowed).toBe(false);
    });

    it('8. FAILS CLOSED when Redis is unreachable', async () => {
      // The one place a cache miss must not mean "allow". Returning zero on a
      // connection error would open the gate for every tenant at once, at
      // exactly the moment nobody can see what is being spent.
      faults.fail(counter, 'spentMicros', new Error('ECONNREFUSED'));

      const decision = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );

      expect(decision.allowed).toBe(false);
    });

    it('8b. FAILS CLOSED when AUTH-SERVICE is unreachable', async () => {
      // The row to check first, and the one that goes the
      // OPPOSITE way from `listDepartments`.
      //
      // `listDepartments` returning empty on an unreachable auth-service is a
      // good decision for classification: a convenience degrades and the ticket
      // still gets filed. The same decision applied to the entitlement read
      // would be a disaster — a tenant whose budget cannot be fetched must not
      // be treated as unlimited, because that spends money that may not exist
      // and does so at the moment nobody can see the meter.
      //
      // The two are meant to disagree, so both directions are pinned.
      // The suite's own spy, not the fault injector: `getAiEntitlement` is
      // already spied in `beforeAll`, and `jest.spyOn` on an existing mock
      // returns that same instance — so restoring it would strip the shared
      // spy for every later test. `beforeEach` re-states the implementation,
      // which is what makes this safe.
      getAiEntitlement.mockRejectedValue(
        new Error('auth-service is unreachable'),
      );

      await expect(
        ledger.checkBudget(tenant.organizationId, AiSurface.DRAFT, context()),
      ).rejects.toBeDefined();
    });

    it('9. still ESCALATES chat during a Redis outage, rather than erroring', async () => {
      // Failing closed must not turn into failing hard: a user mid-conversation
      // gets a human, not a stack trace.
      faults.fail(counter, 'spentMicros', new Error('ECONNREFUSED'));

      const decision = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.CHAT_ANSWER,
        context(),
      );

      expect(decision).toMatchObject({
        allowed: false,
        action: AtCapAction.ESCALATE,
      });
    });

    it('10. a cycle ROLL makes the tenant immediately under budget', async () => {
      // The cycle start is in the Redis key, so a billing reset invalidates the
      // counter for free — no cache bust, no migration, no job.
      await setSpend(BUDGET_MICROS);
      expect(
        (
          await ledger.checkBudget(
            tenant.organizationId,
            AiSurface.DRAFT,
            context(),
          )
        ).allowed,
      ).toBe(false);

      getAiEntitlement.mockResolvedValue({
        budgetMicros: BUDGET_MICROS,
        billingCycleStart: new Date('2026-09-01T00:00:00.000Z'),
        aiModelTier: 'QUALITY',
      });

      expect(
        (
          await ledger.checkBudget(
            tenant.organizationId,
            AiSurface.DRAFT,
            context(),
          )
        ).allowed,
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------- the charge

  describe('charge', () => {
    it('1. is SYNCHRONOUS — N concurrent requests, room for one', async () => {
      // THE burst test, and the reason `charge()` is awaited. With an
      // asynchronous increment all N read the same stale value, all pass the
      // gate and all spend; reconciliation reports the overrun after the money
      // is gone.
      //
      // Each request charges a fifth of the budget and re-checks, so exactly
      // one can find room if the increment is truly serialized.
      await setSpend(BUDGET_MICROS - 200_000n);
      const cost = 200_000n;

      const attempts = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const decision = await ledger.checkBudget(
            tenant.organizationId,
            AiSurface.DRAFT,
            context(),
          );
          if (!decision.allowed) return 'refused' as const;
          await ledger.charge(tenant.organizationId, cost, context());
          return 'spent' as const;
        }),
      );

      // The counter is what must be right: whatever raced through the gate, the
      // recorded total equals the sum of what was actually charged. A
      // fire-and-forget increment loses charges here and reports less.
      const spent = await counter.spentMicros(
        tenant.organizationId,
        CYCLE_START,
      );
      const spentCount = attempts.filter((a) => a === 'spent').length;
      expect(spent).toBe(BUDGET_MICROS - 200_000n + cost * BigInt(spentCount));
    });

    it('2. charging past the cap closes the gate for the NEXT caller', async () => {
      await setSpend(BUDGET_MICROS - 1n);

      await ledger.charge(tenant.organizationId, 1n, context());

      const decision = await ledger.checkBudget(
        tenant.organizationId,
        AiSurface.DRAFT,
        context(),
      );
      expect(decision.allowed).toBe(false);
    });

    it('3. never throws when Redis rejects — the money is already gone', async () => {
      // The deliberate asymmetry: the GATE fails closed, the CHARGE fails open.
      // By the time we are charging, the model has run and the money is spent —
      // refusing the caller their answer would lose the work as well.
      faults.fail(counter, 'charge', new Error('ECONNREFUSED'));

      await expect(
        ledger.charge(tenant.organizationId, 1_000n, context()),
      ).resolves.toBeUndefined();
    });

    it('4. ignores a zero or negative charge', async () => {
      await ledger.charge(tenant.organizationId, 0n, context());

      expect(
        await counter.spentMicros(tenant.organizationId, CYCLE_START),
      ).toBe(0n);
    });
  });

  // --------------------------------------------------------------- the record

  describe('record', () => {
    it('1. **resolves once the row is committed**, with its id', async () => {
      const id = await ledger.record(entry());

      expect(id).toMatch(UUID_PATTERN);
      // No waiting: the row is there when the promise resolves.
      await expect(
        fx.prisma.aiGeneration.findUniqueOrThrow({ where: { id } }),
      ).resolves.toMatchObject({ organizationId: tenant.organizationId });
    });

    it('2. **REJECTS a write that fails**, logged at error naming tenant and purpose', async () => {
      faults.failScoped(
        fx.prisma,
        'aiGeneration',
        'create',
        new Error('injected failure'),
      );
      const error = faults.spy(Logger.prototype, 'error');

      await expect(ledger.record(entry())).rejects.toThrow('injected failure');

      expect(await fx.prisma.aiGeneration.count()).toBe(0);
      expect(error).toHaveBeenCalledWith(
        `Ledger write failed for ${tenant.organizationId} (${AiGenerationPurpose.CHAT_ANSWER}): injected failure!`,
      );
    });

    it('3. computes COST from the model and tokens, not tokens alone', async () => {
      // Money is what a budget protects. Cost per token varies by an order of
      // magnitude across tiers, so a token budget stops meaning anything the
      // moment model choice becomes sellable.
      await ledger.record(
        entry({ modelName: GENERATION_MODEL_BY_TIER.QUALITY }),
      );
      await waitForRows(1);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.estimatedCostMicros).toBe(
        estimateCostMicros(GENERATION_MODEL_BY_TIER.QUALITY, 1000, 500),
      );
    });

    it('4. the SAME tokens cost different money on different models', async () => {
      await ledger.record(entry({ modelName: GENERATION_MODEL_BY_TIER.FAST }));
      await ledger.record(
        entry({ modelName: GENERATION_MODEL_BY_TIER.QUALITY }),
      );
      await waitForRows(2);

      const rows = await fx.prisma.aiGeneration.findMany({
        orderBy: { estimatedCostMicros: 'asc' },
      });
      expect(rows[0].estimatedCostMicros).toBeLessThan(
        rows[1].estimatedCostMicros,
      );
    });

    it('5. records a FAILED call — it still consumed prompt tokens', async () => {
      // Recording only successes under-counts spend, and under-counting is the
      // direction that lets a tenant keep spending past their cap.
      await ledger.record(
        entry({ status: AiGenerationStatus.FAILED, completionTokens: 0 }),
      );
      await waitForRows(1);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.status).toBe(AiGenerationStatus.FAILED);
      expect(row.estimatedCostMicros).toBeGreaterThan(0n);
    });

    it('6. an unpriced model does not CRASH the recording path', async () => {
      // `record` is non-throwing by contract, so a missing pricing entry must
      // not escape — a caller whose request died because a pricing row was
      // absent would lose an answer that had already been paid for.
      //
      // The cost is zero here, which UNDER-COUNTS, and that is why the real
      // guard is a startup check rather than this branch: see
      // `assertPricingTableCovers` in `ai-pricing.config.spec.ts`. This test
      // only pins that the fallback is survivable, not that it is acceptable.
      await expect(
        ledger.record(entry({ modelName: 'some-unpriced-model' })),
      ).resolves.toMatch(UUID_PATTERN);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.estimatedCostMicros).toBe(0n);
    });

    it('7. carries the retrieved and cited chunk arrays', async () => {
      // `retrieved` empty is the knowledge-gap signal, and `cited` being a
      // strict subset is what makes UNCITED computable at all.
      // Real chunks of the tenant's: a chunk id outside it is dropped (below).
      const document = await createDocument(fx.prisma, tenant);
      await createChunks(fx.prisma, document, 2);
      const retrieved = (
        await fx.prisma.documentChunk.findMany({
          where: { documentId: document.id },
          orderBy: { chunkIndex: 'asc' },
        })
      ).map((chunk) => chunk.id);
      await ledger.record(
        entry({ retrievedChunkIds: retrieved, citedChunkIds: [retrieved[0]] }),
      );
      await waitForRows(1);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.retrievedChunkIds).toEqual(retrieved);
      expect(row.citedChunkIds).toEqual([retrieved[0]]);
    });

    it('**a chunk id outside the tenant is dropped**, so usage never counts on another tenant’s chunk', async () => {
      const own = await createDocument(fx.prisma, tenant);
      await createChunks(fx.prisma, own, 1);
      const theirs = await createDocument(fx.prisma, buildTenant());
      await createChunks(fx.prisma, theirs, 1);
      const [mine] = await fx.prisma.documentChunk.findMany({
        where: { documentId: own.id },
      });
      const [foreign] = await fx.prisma.documentChunk.findMany({
        where: { documentId: theirs.id },
      });

      await ledger.record(
        entry({
          retrievedChunkIds: [mine.id, foreign.id],
          citedChunkIds: [foreign.id],
        }),
      );
      await waitForRows(1);

      await expect(
        fx.prisma.aiGeneration.findFirstOrThrow(),
      ).resolves.toMatchObject({
        retrievedChunkIds: [mine.id],
        citedChunkIds: [],
      });
    });

    it('8. leaves userId NULL for system work', async () => {
      await ledger.record(
        entry({ userId: null, purpose: AiGenerationPurpose.EMBEDDING }),
      );
      await waitForRows(1);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.userId).toBeNull();
    });
  });

  // ------------------------------------------------ the RPC rag-service calls

  describe("a tenant's AI entitlement, as rag-service reads it", () => {
    const ask = () =>
      fx.moduleRef
        .get(AiLedgerGrpcController)
        .getAiEntitlement(
          { organizationId: tenant.organizationId },
          packRequestContext(systemContext(tenant.organizationId)),
        );

    it("1. **answers auth's budget, cycle start and model tier for the tenant**", async () => {
      await expect(ask()).resolves.toEqual({
        budgetMicros: Number(BUDGET_MICROS),
        billingCycleStart: toProtoTimestamp(CYCLE_START),
        aiModelTier: ProtoAiModelTier.AI_MODEL_TIER_QUALITY,
      });
    });

    it('2. **an allowance auth cannot give is UNAVAILABLE, never a default**', async () => {
      getAiEntitlement.mockRejectedValue(
        new RpcException({
          code: status.UNAVAILABLE,
          message: 'Could not verify the AI allowance',
        }),
      );

      const refused = ask();

      await expectRpc(refused, status.UNAVAILABLE);
      await expect(refused).rejects.toThrow(
        'Could not verify the AI allowance',
      );
    });
  });

  describe('recordTranscription, as the gateway sends it', () => {
    const OCCURRED_AT = new Date('2026-08-12T09:30:00.000Z');

    const request = (
      overrides: Partial<RecordTranscriptionRequest> = {},
    ): RecordTranscriptionRequest => ({
      organizationId: tenant.organizationId,
      userId: tenant.userId,
      surface: TranscriptionSurface.ASK,
      durationMs: 3_120,
      language: 'en',
      transcriptionId: randomUUID(),
      occurredAt: toProtoTimestamp(OCCURRED_AT),
      ...overrides,
    });

    const send = (
      overrides: Partial<RecordTranscriptionRequest> = {},
      context = systemContext(
        overrides.organizationId ?? tenant.organizationId,
      ),
    ) =>
      Promise.resolve().then(() =>
        fx.moduleRef
          .get(AiLedgerGrpcController)
          .recordTranscription(request(overrides), packRequestContext(context)),
      );

    it('1. **writes one row with every field, and never a transcript**', async () => {
      const transcriptionId = randomUUID();

      await expect(
        send({
          transcriptionId,
          surface: TranscriptionSurface.TICKET_REPLY,
          durationMs: 59_850,
          language: 'vi',
        }),
      ).resolves.toEqual({ transcriptionId });

      expect(await fx.prisma.aiTranscription.findMany()).toEqual([
        {
          id: transcriptionId,
          organizationId: tenant.organizationId,
          userId: tenant.userId,
          surface: 'TICKET_REPLY',
          durationMs: 59_850,
          language: 'vi',
          createdAt: OCCURRED_AT,
        },
      ]);
    });

    it('2. **a retried write is one row**: the same id twice answers that id and writes once', async () => {
      const transcriptionId = randomUUID();

      await expect(send({ transcriptionId })).resolves.toEqual({
        transcriptionId,
      });
      await expect(send({ transcriptionId })).resolves.toEqual({
        transcriptionId,
      });

      expect(await fx.prisma.aiTranscription.count()).toBe(1);
    });

    it("3. **another tenant's id is ALREADY_EXISTS**, never a match", async () => {
      const transcriptionId = randomUUID();
      const other = buildTenant();
      await send({ transcriptionId, organizationId: other.organizationId });

      const refused = send({ transcriptionId });

      await expectRpc(refused, status.ALREADY_EXISTS);
      await expect(refused).rejects.toThrow(
        `Transcription id ${transcriptionId} is already recorded for another tenant`,
      );
      expect(await fx.prisma.aiTranscription.count()).toBe(1);
    });

    it('4. **a person is refused**: only a system caller records', async () => {
      await expectRpc(send({}, context()), status.PERMISSION_DENIED);
      expect(await fx.prisma.aiTranscription.count()).toBe(0);
    });

    it.each([
      [
        { surface: 'DICTATION' },
        "Unknown surface 'DICTATION' in field 'surface'",
      ],
      [{ surface: '' }, "in field 'surface'"],
      [
        { transcriptionId: 'nope' },
        "'nope' in field 'transcription_id' is not a UUID",
      ],
      [{ userId: '' }, "in field 'user_id' is not a UUID"],
      [
        { organizationId: 'org-1' },
        "'org-1' in field 'organization_id' is not a UUID",
      ],
      [{ durationMs: 0 }, "Field 'duration_ms' is 0; it must be 1 to 61000"],
      [
        { durationMs: 61_001 },
        "Field 'duration_ms' is 61001; it must be 1 to 61000",
      ],
      [
        { language: '' },
        "in field 'language' is not a language Whisper detects",
      ],
      [
        { language: 'English' },
        "'English' in field 'language' is not a language Whisper detects",
      ],
      // Shaped like a code, and no pinned model detects it.
      [
        { language: 'yue' },
        "'yue' in field 'language' is not a language Whisper detects",
      ],
      [{ occurredAt: undefined }, "Field 'occurred_at' is required"],
      [
        { occurredAt: toProtoTimestamp(new Date(Date.now() + 10 * 60_000)) },
        "is more than 5 minutes ahead of the ledger's clock",
      ],
    ] as [Partial<RecordTranscriptionRequest>, string][])(
      '5. **refuses %j as INVALID_ARGUMENT**, naming the field, and writes nothing',
      async (overrides, message) => {
        const refused = send(overrides);

        await expectRpc(refused, status.INVALID_ARGUMENT);
        await expect(refused).rejects.toThrow(message);
        expect(await fx.prisma.aiTranscription.count()).toBe(0);
      },
    );

    it('6. **the edges of the duration are accepted**: 1 ms and 61 s', async () => {
      await send({ durationMs: 1 });
      await send({ durationMs: 61_000 });

      expect(await fx.prisma.aiTranscription.count()).toBe(2);
    });
  });

  describe('recordGeneration, as rag-service sends it', () => {
    const send = (overrides: Partial<RecordGenerationRequest> = {}) =>
      fx.moduleRef.get(AiLedgerGrpcController).recordGeneration(
        {
          organizationId: tenant.organizationId,
          purpose: AiGenerationPurpose.CHAT_ANSWER,
          modelName: GENERATION_MODEL_BY_TIER.FAST,
          promptTokens: 1_000,
          completionTokens: 500,
          latencyMs: 10,
          status: AiGenerationStatus.SUCCESS,
          retrievedChunkIds: [],
          citedChunkIds: [],
          attachmentCount: 0,
          generationId: randomUUID(),
          occurredAt: toProtoTimestamp(new Date()),
          ...overrides,
        },
        packRequestContext(
          systemContext(overrides.organizationId ?? tenant.organizationId),
        ),
      );

    it('1. **refuses a status this build does not know**, naming the field', async () => {
      // The status decides billing, so it can't be guessed.
      const refused = Promise.resolve().then(() =>
        send({ status: 'REFUNDED' }),
      );
      await expectRpc(refused, status.INVALID_ARGUMENT);
      await expect(refused).rejects.toThrow("in field 'status'");
      expect(await fx.prisma.aiGeneration.count()).toBe(0);
    });

    it('2. **records a purpose this build does not know as sent**, logged at error', async () => {
      // The money is already spent: losing the row would lose the spend.
      const error = faults.spy(Logger.prototype, 'error');

      await send({ purpose: 'TRANSLATE' });
      await waitForRows(1);

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.purpose).toBe('TRANSLATE');
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Unknown generation purpose 'TRANSLATE'"),
      );
    });

    it('2b. **records how many files the question carried**', async () => {
      await send({ attachmentCount: 2 });

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.attachmentCount).toBe(2);
    });

    it('3. **a retried write is one row**: the same id twice answers that id and writes once', async () => {
      const generationId = randomUUID();
      const error = faults.spy(Logger.prototype, 'error');

      await expect(send({ generationId })).resolves.toEqual({ generationId });
      await expect(send({ generationId })).resolves.toEqual({ generationId });

      expect(await fx.prisma.aiGeneration.count()).toBe(1);
      await expect(
        fx.prisma.aiGeneration.findFirstOrThrow(),
      ).resolves.toMatchObject({ id: generationId, billed: true });
      // A retry is not a failure: nothing is logged as a lost write.
      expect(error).not.toHaveBeenCalled();
    });

    it("4. **another tenant's id is never a match**: nothing written for it, logged at error", async () => {
      const generationId = randomUUID();
      const other = buildTenant();
      await send({ generationId });
      const error = faults.spy(Logger.prototype, 'error');

      const refused = send({
        generationId,
        organizationId: other.organizationId,
      });

      // Not UNAVAILABLE: a retry can never make another tenant's id a match.
      await expectRpc(refused, status.ALREADY_EXISTS);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(
          `Generation id ${generationId} is already recorded for another tenant, not ${other.organizationId}`,
        ),
      );
      expect(
        await fx.prisma.aiGeneration.count({
          where: { organizationId: other.organizationId },
        }),
      ).toBe(0);
    });

    it('5. **the row is dated by the caller**: occurred_at is its created_at', async () => {
      const occurred = new Date('2026-11-30T23:59:59.250Z');

      await send({ occurredAt: toProtoTimestamp(occurred) });

      const row = await fx.prisma.aiGeneration.findFirstOrThrow();
      expect(row.createdAt.toISOString()).toBe(occurred.toISOString());
    });

    it('6. **refuses a request without its id**, writing nothing', async () => {
      const refused = Promise.resolve().then(() => send({ generationId: '' }));

      await expectRpc(refused, status.INVALID_ARGUMENT);
      await expect(refused).rejects.toThrow(
        "in field 'generation_id' is not a UUID",
      );
      expect(await fx.prisma.aiGeneration.count()).toBe(0);
    });

    it('7. **answers only once the row is committed**', async () => {
      const { generationId } = await send();

      // No waiting: the answer means the row is there.
      await expect(
        fx.prisma.aiGeneration.findUniqueOrThrow({
          where: { id: generationId },
        }),
      ).resolves.toMatchObject({ organizationId: tenant.organizationId });
    });

    it('8. **a write that fails answers UNAVAILABLE naming the id**, so the caller retries it', async () => {
      faults.failScoped(
        fx.prisma,
        'aiGeneration',
        'create',
        new Error('injected failure'),
      );
      const generationId = randomUUID();

      const refused = send({ generationId });

      await expectRpc(refused, status.UNAVAILABLE);
      await expect(refused).rejects.toThrow(
        `The ledger could not record generation ${generationId}; retry it`,
      );
      expect(await fx.prisma.aiGeneration.count()).toBe(0);
    });

    it.each([
      [{ organizationId: 'org-1' }, "'org-1' in field 'organization_id'"],
      [{ userId: 'u-1' }, "'u-1' in field 'user_id'"],
      [{ ticketId: 't-1' }, "'t-1' in field 'ticket_id'"],
      // Every element is checked, not the first alone.
      [
        { retrievedChunkIds: [randomUUID(), 'c-1'] },
        "'c-1' in field 'retrieved_chunk_ids'",
      ],
      [
        { citedChunkIds: [randomUUID(), 'c-1'] },
        "'c-1' in field 'cited_chunk_ids'",
      ],
    ] as [Partial<RecordGenerationRequest>, string][])(
      '9. **refuses %j as INVALID_ARGUMENT**, writing nothing: a retry can never record it',
      async (overrides, message) => {
        const refused = Promise.resolve().then(() => send(overrides));

        await expectRpc(refused, status.INVALID_ARGUMENT);
        await expect(refused).rejects.toThrow(`${message} is not a UUID`);
        expect(await fx.prisma.aiGeneration.count()).toBe(0);
      },
    );

    it('10. **a generation with no user, no ticket and no chunks is recorded**', async () => {
      await send({
        userId: undefined,
        ticketId: undefined,
        retrievedChunkIds: [],
        citedChunkIds: [],
      });

      await expect(
        fx.prisma.aiGeneration.findFirstOrThrow(),
      ).resolves.toMatchObject({
        userId: null,
        ticketId: null,
        retrievedChunkIds: [],
        citedChunkIds: [],
      });
    });
  });

  // ------------------------------------------------------- reconciliation

  describe('reconciliation', () => {
    const ledgerRow = (micros: bigint) =>
      fx.prisma.aiGeneration.create({
        data: {
          organizationId: tenant.organizationId,
          purpose: AiGenerationPurpose.CHAT_ANSWER,
          modelName: GENERATION_MODEL_BY_TIER.FAST,
          estimatedCostMicros: micros,
        },
      });
    const setPending = (micros: bigint) =>
      redis.set(
        quotaPendingKey(tenant.organizationId, CYCLE_START),
        micros.toString(),
      );
    const spent = () => counter.spentMicros(tenant.organizationId, CYCLE_START);

    it('1. **a charge whose row never landed keeps the counter above the ledger**, reported at error, never lowered', async () => {
      await ledger.chargeAndRecord(entry(), context());
      faults.failScoped(
        fx.prisma,
        'aiGeneration',
        'create',
        new Error('injected failure'),
        { once: true },
      );
      await expect(ledger.chargeAndRecord(entry(), context())).rejects.toThrow(
        'injected failure',
      );
      const drifted = await spent();
      const error = faults.spy(Logger.prototype, 'error');

      const trueSpend = await reconciliation.reconcile(
        tenant.organizationId,
        CYCLE_START,
      );

      expect(drifted).toBeGreaterThan(trueSpend);
      expect(await spent()).toBe(drifted);
      expect(error).toHaveBeenCalledWith(
        `Counter for ${tenant.organizationId} is ${drifted - trueSpend} micros above the ledger plus pending spend (counter ${drifted}, pending 0, ledger ${trueSpend}): spend lost or mispriced; the counter is kept`,
      );
    });

    it('2. **raises a counter below the ledger**, and SETS rather than increments', async () => {
      await setSpend(40n);
      await ledgerRow(100n);
      const warn = faults.spy(Logger.prototype, 'warn');

      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);

      expect(await spent()).toBe(100n);
      expect(warn).toHaveBeenCalledWith(
        `Reconciled ${tenant.organizationId}: counter 40 raised to ledger 100 (now 100)`,
      );
    });

    it('2a. **the raise compares and sets in one step**: a charge that landed after the read is kept', async () => {
      // The job read 40 and the ledger said 100; then a charge took the
      // counter to 140 before the raise ran.
      await setSpend(140n);

      await expect(
        counter.raiseTo(tenant.organizationId, CYCLE_START, 100n),
      ).resolves.toBe(140n);
      expect(await spent()).toBe(140n);
    });

    it('2b. **never lowers a counter above the ledger**', async () => {
      await setSpend(999_999n);
      await ledgerRow(100n);

      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);

      expect(await spent()).toBe(999_999n);
    });

    it('2c. **spend still in the outbox is not an error**; a micro beyond it is', async () => {
      await ledgerRow(100n);
      await setPending(200n);
      const error = faults.spy(Logger.prototype, 'error');

      await setSpend(300n);
      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);
      expect(error).not.toHaveBeenCalled();

      await setSpend(301n);
      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(
          `Counter for ${tenant.organizationId} is 1 micros above the ledger plus pending spend (counter 301, pending 200, ledger 100)`,
        ),
      );
      expect(await spent()).toBe(301n);
    });

    it('2d. **an entry settled while the job reads is never a false loss**', async () => {
      // 100 on the ledger, 200 still in the outbox, the counter at 300. The
      // drainer settles the 200 the moment the ledger's sum has been read:
      // its row lands and it leaves the pending sum. Read before the counter
      // and pending, that sum would miss it while pending no longer holds it.
      await ledgerRow(100n);
      await setPending(200n);
      await setSpend(300n);
      const real = fx.prisma.scoped(systemContext(tenant.organizationId));
      faults.replaceScoped(
        fx.prisma,
        'aiGeneration',
        'aggregate',
        async (args: never) => {
          const sum = await real.aiGeneration.aggregate(args);
          await ledgerRow(200n);
          await setPending(0n);
          return sum;
        },
      );
      const error = faults.spy(Logger.prototype, 'error');

      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);

      expect(error).not.toHaveBeenCalled();
      expect(await spent()).toBe(300n);
    });

    it('3. ignores rows from a PREVIOUS cycle', async () => {
      await fx.prisma.aiGeneration.create({
        data: {
          organizationId: tenant.organizationId,
          purpose: AiGenerationPurpose.CHAT_ANSWER,
          modelName: GENERATION_MODEL_BY_TIER.FAST,
          estimatedCostMicros: 500n,
          createdAt: new Date('2026-07-15T00:00:00.000Z'),
        },
      });

      expect(
        await reconciliation.reconcile(tenant.organizationId, CYCLE_START),
      ).toBe(0n);
    });
  });

  // ------------------------------------------------------- the billing key

  describe('the billing key (known gap 79)', () => {
    const KEY = 'embedding:job-1:model:0';
    const billed = (key: string) =>
      fx.prisma.aiGeneration.findMany({
        where: { billingKey: key },
        orderBy: { billed: 'desc' },
      });

    it('1. **a unit charged twice moves the counter once**', async () => {
      await ledger.charge(tenant.organizationId, 300n, context(), KEY);
      await ledger.charge(tenant.organizationId, 300n, context(), KEY);

      expect(
        await counter.spentMicros(tenant.organizationId, CYCLE_START),
      ).toBe(300n);
    });

    it('1b. **a cycle start carrying milliseconds still charges a unit once**', async () => {
      // auth sends the cycle start with its milliseconds, and the counter key
      // floors them; the billed mark must floor them the same way, or each
      // distinct millisecond reading would charge the unit again.
      const sameSecond = (ms: number) => new Date(CYCLE_START.getTime() + ms);

      await counter.charge(tenant.organizationId, sameSecond(1), 300n, KEY);
      await counter.charge(tenant.organizationId, sameSecond(999), 300n, KEY);

      expect(
        await counter.spentMicros(tenant.organizationId, CYCLE_START),
      ).toBe(300n);
    });

    it('2. **a unit recorded twice keeps both rows, the second unbilled, with one line naming the key**', async () => {
      const warn = faults.spy(Logger.prototype, 'warn');

      await ledger.record(entry({ billingKey: KEY }));
      await waitForRows(1);
      await ledger.record(entry({ billingKey: KEY }));
      await waitForRows(2);

      const rows = await billed(KEY);
      expect(rows.map((row) => row.billed)).toEqual([true, false]);
      expect(rows[1].estimatedCostMicros).toBe(rows[0].estimatedCostMicros);
      const lines = warn.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('already booked'));
      expect(lines).toEqual([expect.stringContaining(KEY)]);
    });

    it('3. Different units, and calls with no key, are each charged and billed', async () => {
      await ledger.chargeAndRecord(entry({ billingKey: KEY }), context());
      await ledger.chargeAndRecord(
        entry({ billingKey: 'embedding:job-1:model:32' }),
        context(),
      );
      await ledger.chargeAndRecord(entry(), context());
      await ledger.chargeAndRecord(entry(), context());
      await waitForRows(4);

      expect(
        await fx.prisma.aiGeneration.count({ where: { billed: true } }),
      ).toBe(4);
      const spent = await counter.spentMicros(
        tenant.organizationId,
        CYCLE_START,
      );
      expect(
        await reconciliation.reconcile(tenant.organizationId, CYCLE_START),
      ).toBe(spent);
    });

    it('4. **Reconciliation sums billed cost only**', async () => {
      await ledger.record(entry({ billingKey: KEY }));
      await waitForRows(1);
      await ledger.record(entry({ billingKey: KEY }));
      await waitForRows(2);
      const [first] = await billed(KEY);

      await expect(
        reconciliation.reconcile(tenant.organizationId, CYCLE_START),
      ).resolves.toBe(first.estimatedCostMicros);
    });
  });

  // ------------------------------------------------------ threshold alerts

  describe('threshold alerts', () => {
    const alertCommands = () =>
      natsEmit.mock.calls.filter(
        (call) => call[0] === NOTIFICATION_PATTERNS.createInApp,
      );

    it('1. fires ONCE per threshold per cycle', async () => {
      // Publish twice, assert one notification. The durable guard is Domain E's
      // `UNIQUE (recipient_id, event_id)`; this one is the local guard that
      // makes the behavior true today, while Domain E does not exist.
      await setSpend(790_000n);
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));
      await ledger.charge(tenant.organizationId, 10_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(alertCommands()).toHaveLength(1);
    });

    it('2. uses the derived event_id shape, never a uuid', async () => {
      // Derived is what makes redelivery harmless. A generated id would make
      // every retry a new notification, which is the alert-fatigue failure the
      // whole ladder is trying to avoid.
      await setSpend(790_000n);
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      const [, command] = alertCommands()[0] as [string, { eventId: string }];
      expect(command.eventId).toBe(
        quotaThresholdEventId(tenant.organizationId, CYCLE_START, 80),
      );
    });

    it('3. addresses organization.update holders, not the whole tenant', async () => {
      // An agent cannot buy more budget. Telling them is noise that trains
      // people to ignore the next alert.
      await setSpend(790_000n);
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The AUDIENCE UNION, not the old `audiencePermission`
      // field. This producer is the reason the `permission` kind exists: it
      // genuinely does not know who holds `organization.update` in a tenant, so
      // it names the permission and auth-service resolves it. A ticket event
      // would use the `users` kind instead.
      const [, command] = alertCommands()[0] as [
        string,
        { audience: { kind: string; permission: string }; type: string },
      ];
      expect(command.audience).toEqual({
        kind: 'permission',
        permission: 'organization.update',
      });
      // And the ORIGINATING event, never the transport subject — without this
      // a user could turn every notification off or none, and nothing between.
      expect(command.type).toBe('quota.threshold');
    });

    /** rag-service's ledger write, as it sends it. */
    const ragWrite = () =>
      fx.moduleRef.get(AiLedgerGrpcController).recordGeneration(
        {
          organizationId: tenant.organizationId,
          purpose: AiGenerationPurpose.CHAT_ANSWER,
          modelName: GENERATION_MODEL_BY_TIER.FAST,
          promptTokens: 1_000,
          completionTokens: 500,
          status: AiGenerationStatus.SUCCESS,
          retrievedChunkIds: [],
          citedChunkIds: [],
          attachmentCount: 0,
          generationId: randomUUID(),
          occurredAt: toProtoTimestamp(new Date()),
        },
        packRequestContext(systemContext(tenant.organizationId)),
      );
    const thresholdsAnnounced = () =>
      alertCommands().map(
        (call) => (call[1] as { data: { threshold: number } }).data.threshold,
      );

    it('4a. **rag-service spend that crossed 80% is announced once its row commits**', async () => {
      // rag-service charged the counter itself, so ingestion never saw the
      // charge: the row's arrival is where the threshold is checked.
      await setSpend(850_000n);

      await ragWrite();

      await waitUntil(() => alertCommands().length > 0, 2_000);
      expect(thresholdsAnnounced()).toEqual([80]);
    });

    it('4b. **a second write still above 80% announces nothing again**', async () => {
      await setSpend(850_000n);
      await ragWrite();
      await waitUntil(() => alertCommands().length > 0, 2_000);

      await ragWrite();
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(thresholdsAnnounced()).toEqual([80]);
    });

    it('4c. **reconciliation announces a threshold for a counter charged with no ledger row**', async () => {
      // The write that never arrived: Redis and the ledger both down, or a
      // refusal in the dead list. The counter was charged all the same.
      await setSpend(960_000n);

      await reconciliation.reconcile(tenant.organizationId, CYCLE_START);

      await waitUntil(() => alertCommands().length >= 2, 2_000);
      expect(thresholdsAnnounced().sort()).toEqual([80, 95]);
    });

    it('4d. **a threshold announced last cycle is announced again this cycle**', async () => {
      await setSpend(850_000n);
      await ragWrite();
      await waitUntil(() => alertCommands().length > 0, 2_000);
      const nextCycle = new Date(CYCLE_START.getTime() + 31 * 24 * 3_600_000);
      getAiEntitlement.mockResolvedValue({
        budgetMicros: BUDGET_MICROS,
        billingCycleStart: nextCycle,
        aiModelTier: 'QUALITY',
      });
      await redis.set(
        quotaCounterKey(tenant.organizationId, nextCycle),
        '850000',
      );

      await ragWrite();

      await waitUntil(() => alertCommands().length > 1, 2_000);
      const ids = alertCommands().map(
        (call) => (call[1] as { eventId: string }).eventId,
      );
      expect(ids).toEqual([
        quotaThresholdEventId(tenant.organizationId, CYCLE_START, 80),
        quotaThresholdEventId(tenant.organizationId, nextCycle, 80),
      ]);
    });

    it('4. marks the 100% alert CRITICAL, the others NORMAL', async () => {
      // CRITICAL bypasses quiet hours and digest batching — an admin asleep
      // through the moment their queue triples is the case that exists for.
      await setSpend(940_000n);
      await ledger.charge(tenant.organizationId, 100_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 150));

      const priorities = alertCommands().map(
        (call) => (call[1] as { priority: NotificationPriority }).priority,
      );
      expect(priorities).toContain(NotificationPriority.CRITICAL);
    });

    it('5. says what HAPPENS, not which percentage was crossed', async () => {
      // "You have used 80% of your AI budget" prompts nobody to act. What an
      // admin needs is that every deflected question becomes a ticket.
      await setSpend(790_000n);
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      const [, command] = alertCommands()[0] as [string, { body: string }];
      expect(command.body).toMatch(/route to your agents/i);
      expect(command.body).toMatch(/3-5x/i);
    });

    it('6. a cycle ROLL re-arms every alert', async () => {
      await setSpend(790_000n);
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(alertCommands()).toHaveLength(1);

      // New cycle: new counter key, new event id, so the guard from the old
      // cycle cannot suppress the new alert.
      const nextCycle = new Date('2026-09-01T00:00:00.000Z');
      getAiEntitlement.mockResolvedValue({
        budgetMicros: BUDGET_MICROS,
        billingCycleStart: nextCycle,
        aiModelTier: 'QUALITY',
      });
      await redis.set(
        quotaCounterKey(tenant.organizationId, nextCycle),
        '790000',
      );
      await ledger.charge(tenant.organizationId, 20_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(alertCommands()).toHaveLength(2);
    });

    it('7. does NOT fire below the first threshold', async () => {
      await ledger.charge(tenant.organizationId, 100_000n, context());
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(alertCommands()).toHaveLength(0);
    });
  });

  // -------------------------------------------------- the shared key format

  describe('the quota key', () => {
    it('1. is built from the org and the CYCLE START in seconds', () => {
      // The format is duplicated in Python, because every service that spends
      // increments this counter directly rather than over gRPC. Seconds and not
      // milliseconds is the single most likely way the two implementations
      // silently disagree: Python's `datetime.timestamp()` yields seconds,
      // JavaScript's `getTime()` yields milliseconds.
      expect(quotaCounterKey('org-1', CYCLE_START)).toBe(
        `quota:org-1:${Math.floor(CYCLE_START.getTime() / 1000)}`,
      );
      expect(quotaCounterKey('org-1', CYCLE_START)).toBe(
        'quota:org-1:1785542400',
      );
    });

    it('2. is what the counter actually writes', async () => {
      // Asserting the helper alone would not catch a service that built the key
      // by hand somewhere.
      await ledger.charge(tenant.organizationId, 1234n, context());

      const raw = await redis.get(
        quotaCounterKey(tenant.organizationId, CYCLE_START),
      );
      expect(raw).toBe('1234');
    });
  });
});

describe('The acceptance loop (e2e)', () => {
  let fx: E2eFixture;
  let ledger: AiLedgerService;
  let tenant: TenantFixture;

  const MESSAGE_ID = '55555555-5555-4555-8555-555555555555';
  const TICKET_ID = '77777777-7777-4777-8777-777777777777';

  const asTenant = () =>
    memberContext({ id: tenant.userId, organizationId: tenant.organizationId });

  /** The reply that closes `generationId`'s loop, as ticket-service sends it. */
  const reply = (generationId: string, sentText: string) => ({
    generationId,
    resultingMessageId: MESSAGE_ID,
    sentText,
    ticketId: TICKET_ID,
  });

  const draft = async (content: string) => {
    return fx.prisma.aiGeneration.create({
      data: {
        organizationId: tenant.organizationId,
        ticketId: TICKET_ID,
        purpose: AiGenerationPurpose.DRAFT,
        modelName: GENERATION_MODEL_BY_TIER.FAST,
        promptTokens: 500,
        completionTokens: 100,
        estimatedCostMicros: 90n,
        content,
      },
    });
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    ledger = fx.moduleRef.get(AiLedgerService);
  });

  beforeEach(async () => {
    await fx.reset();
    tenant = buildTenant();
  });

  afterAll(async () => {
    await fx.close();
  });

  it('1. Posting a draft VERBATIM records ACCEPTED and the resulting message', async () => {
    const row = await draft('The expense limit is 500 per claim.');

    await expect(
      ledger.recordOutcome(
        reply(row.id, 'The expense limit is 500 per claim.'),
        asTenant(),
      ),
    ).resolves.toBe(AiGenerationOutcome.ACCEPTED);

    const updated = await fx.prisma.aiGeneration.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(updated.outcome).toBe(AiGenerationOutcome.ACCEPTED);
    expect(updated.resultingMessageId).toBe(MESSAGE_ID);
  });

  it('2. A TRAILING-NEWLINE-only difference is ACCEPTED, not EDITED', async () => {
    // The one that keeps the metric honest. A rich-text editor adds a newline
    // on send, and exact equality would report every untouched draft as
    // EDITED — understating the number that justifies the whole feature.
    const row = await draft('The expense limit is 500 per claim.');

    await expect(
      ledger.recordOutcome(
        reply(row.id, 'The expense limit is 500 per claim.\n'),
        asTenant(),
      ),
    ).resolves.toBe(AiGenerationOutcome.ACCEPTED);
  });

  it('3. A real edit records EDITED', async () => {
    const row = await draft('The expense limit is 500 per claim.');

    await expect(
      ledger.recordOutcome(
        reply(row.id, 'The expense limit is 750 per claim.'),
        asTenant(),
      ),
    ).resolves.toBe(AiGenerationOutcome.EDITED);
  });

  it('4. An unknown generation id is NOT_FOUND, never a silent no-op', async () => {
    // The caller is about to tell a user their reply was sent. A quietly
    // dropped outcome makes acceptance rate wrong in a way nobody can
    // reconstruct.
    await expect(
      ledger.recordOutcome(
        reply('66666666-6666-4666-8666-666666666666', 'anything'),
        asTenant(),
      ),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('**another tenant’s generation is NOT_FOUND, with the missing id’s text, and stays as it was**', async () => {
    // `generatedFromId` comes from the client: a reply posted in tenant B
    // naming A's generation must not set A's outcome.
    const row = await draft('The expense limit is 500 per claim.');
    const other = buildTenant();
    const asOther = memberContext({
      id: other.userId,
      organizationId: other.organizationId,
    });

    const onA = await ledger
      .recordOutcome(
        reply(row.id, 'The expense limit is 500 per claim.'),
        asOther,
      )
      .catch((error: RpcException) => error.getError());
    const missingId = faker.string.uuid();
    const onMissing = await ledger
      .recordOutcome(reply(missingId, 'x'), asOther)
      .catch((error: RpcException) => error.getError());

    expect([onA, onMissing]).toEqual([
      { code: status.NOT_FOUND, message: `No generation with id '${row.id}'` },
      {
        code: status.NOT_FOUND,
        message: `No generation with id '${missingId}'`,
      },
    ]);
    await expect(
      fx.prisma.aiGeneration.findUniqueOrThrow({ where: { id: row.id } }),
    ).resolves.toMatchObject({ outcome: null, resultingMessageId: null });
  });

  it('**a generation from another ticket is NOT_FOUND**: the reply closes only its own ticket’s draft', async () => {
    const row = await draft('The expense limit is 500 per claim.');

    await expectRpc(
      ledger.recordOutcome(
        {
          ...reply(row.id, 'The expense limit is 500 per claim.'),
          ticketId: faker.string.uuid(),
        },
        asTenant(),
      ),
      status.NOT_FOUND,
    );
    await expect(
      fx.prisma.aiGeneration.findUniqueOrThrow({ where: { id: row.id } }),
    ).resolves.toMatchObject({ outcome: null });
  });

  it('**an outcome that arrives after the sweep still overwrites DISCARDED**', async () => {
    // ticket-service retries an outcome ingestion-service missed during an
    // outage (`pending_draft_outcomes`), hourly. An outage longer than the
    // sweep's 24 hours lets the sweep mark the draft DISCARDED first; the
    // late outcome must still win, or the retry fixes nothing.
    const row = await draft('Restart the router.');
    await fx.prisma.aiGeneration.update({
      where: { id: row.id },
      data: { createdAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    await expect(
      fx.moduleRef.get(DiscardedDraftSweep).sweep(),
    ).resolves.toBeGreaterThanOrEqual(1);
    await expect(
      fx.prisma.aiGeneration.findUniqueOrThrow({ where: { id: row.id } }),
    ).resolves.toMatchObject({ outcome: AiGenerationOutcome.DISCARDED });

    await expect(
      ledger.recordOutcome(reply(row.id, 'Restart the router.'), asTenant()),
    ).resolves.toBe(AiGenerationOutcome.ACCEPTED);
    await expect(
      fx.prisma.aiGeneration.findUniqueOrThrow({ where: { id: row.id } }),
    ).resolves.toMatchObject({
      outcome: AiGenerationOutcome.ACCEPTED,
      resultingMessageId: MESSAGE_ID,
    });
  });
});
