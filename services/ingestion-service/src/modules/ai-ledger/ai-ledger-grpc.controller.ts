import { Controller, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import {
  AiEntitlementRequest,
  AiEntitlementResponse,
  toProtoAiGenerationOutcome,
  AiJobHealthResponse,
  toProtoAiModelTier,
  toProtoTimestamp,
  AiLedgerServiceController,
  AiLedgerServiceControllerMethods,
  AiUsageRequest,
  AiUsageResponse,
  DocumentAnalyticsRequest,
  fromProtoTimestamp,
  DocumentAnalyticsResponse,
  KnowledgeGapsRequest,
  KnowledgeGapsResponse,
  RecordGenerationOutcomeRequest,
  RecordGenerationOutcomeResponse,
  RecordGenerationRequest,
  RecordGenerationResponse,
  RecordTranscriptionRequest,
  RecordTranscriptionResponse,
  RunAiRollupRequest,
  RunAiRollupResponse,
  unpackCallerContext,
} from '@synapsedesk/grpc-proto';
import {
  SCHEDULED_JOBS,
  UUID_PATTERN,
  isAiGenerationPurpose,
  isAiGenerationStatus,
  isTranscriptionLanguage,
  isTranscriptionSurface,
  MAX_TRANSCRIPTION_MS,
} from '@synapsedesk/contracts';
import {
  AuditPublisher,
  formatErrorMsg,
  JobHealthService,
  requireSystem,
  inBackground,
} from '@synapsedesk/nest-common';
import { AiLedgerService, GenerationIdTakenError } from './ai-ledger.service';
import { AiAnalyticsService } from '../analytics/ai-analytics.service';
import { AiGenerationRollupJob } from '../analytics/ai-generation-rollup.job';
import { LedgerDailySequence } from '../scheduler/ledger-daily.sequence';

/** How far ahead of the ledger's clock a caller's `occurred_at` may be. */
const OCCURRED_AT_MAX_AHEAD_MS = 5 * 60 * 1000;

/** An INVALID_ARGUMENT naming what the caller sent wrong. */
function invalid(message: string): RpcException {
  return new RpcException({ code: status.INVALID_ARGUMENT, message });
}

/**
 * The caller's `occurred_at`, which files the row in a billing cycle: required,
 * and refused when more than 5 minutes ahead of this clock, so a clock running
 * ahead fails here rather than file it in a cycle not yet begun. Past times are
 * allowed: an outbox entry can be days old.
 */
function occurredAtOf(timestamp: RecordGenerationRequest['occurredAt']): Date {
  const occurredAt = fromProtoTimestamp(timestamp);
  if (!occurredAt) throw invalid("Field 'occurred_at' is required");
  const now = new Date();
  if (occurredAt.getTime() - now.getTime() > OCCURRED_AT_MAX_AHEAD_MS) {
    throw invalid(
      `Field 'occurred_at' (${occurredAt.toISOString()}) is more than 5 minutes ahead of the ledger's clock (${now.toISOString()})`,
    );
  }
  return occurredAt;
}

/**
 * The ledger's remote write path — `ai_generations` keeps ONE writer.
 *
 * `rag-service` (Python) and `ticket-service` both produce spend and neither
 * reaches into postgres_ingestion to record it. Service-per-database means the
 * table has exactly one owner, and this is how the other two ask that owner to
 * write.
 *
 * **No tenant check on the context here, and that is deliberate:** the
 * organization id is a FIELD of the request rather than something read from
 * metadata, because the caller is often doing system work with no user at all —
 * an ingestion embedding, a scheduled sweep. What protects this surface is that
 * it is service-to-service only and never routed by the gateway.
 */
@Controller()
@AiLedgerServiceControllerMethods()
export class AiLedgerGrpcController implements AiLedgerServiceController {
  private readonly logger = new Logger(AiLedgerGrpcController.name);

  constructor(
    private readonly ledger: AiLedgerService,
    private readonly analytics: AiAnalyticsService,
    private readonly rollup: AiGenerationRollupJob,
    private readonly jobHealth: JobHealthService,
    private readonly modules: ModuleRef,
    private readonly audit: AuditPublisher,
  ) {}

  /**
   * Returns the id SYNCHRONOUSLY while the row is still being written.
   *
   * The caller needs an id to hand back to a client — it becomes
   * `generatedFromId` on the reply that closes the acceptance loop — and
   * blocking on the write would make bookkeeping a latency cost on a path that
   * has already spent the money.
   *
   * System callers only: rag-service sends the system context of the tenant
   * it generated for, and names that tenant in the request.
   */
  async recordGeneration(
    request: RecordGenerationRequest,
    metadata?: Metadata,
  ): Promise<RecordGenerationResponse> {
    requireSystem(unpackCallerContext(metadata));
    // The status decides billing, so an unknown one is refused. An unknown
    // purpose is recorded as sent: the money is already spent, and the column
    // is a VARCHAR whose readers already meet retired purposes.
    if (!isAiGenerationStatus(request.status)) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Unknown generation status '${request.status}' in field 'status'`,
      });
    }
    // The caller's id is what makes a retried write the same row; without it
    // a retry would bill twice, so a request without one is refused.
    if (!UUID_PATTERN.test(request.generationId)) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Generation id '${request.generationId}' in field 'generation_id' is not a UUID`,
      });
    }
    // Not UNAVAILABLE from the write below: a retry can never record it.
    for (const [field, values] of [
      ['organization_id', [request.organizationId]],
      ['user_id', request.userId === undefined ? [] : [request.userId]],
      ['ticket_id', request.ticketId === undefined ? [] : [request.ticketId]],
      ['retrieved_chunk_ids', request.retrievedChunkIds],
      ['cited_chunk_ids', request.citedChunkIds],
    ] as const) {
      const bad = values.find((value) => !UUID_PATTERN.test(value));
      if (bad !== undefined) {
        throw invalid(`'${bad}' in field '${field}' is not a UUID`);
      }
    }
    const occurredAt = occurredAtOf(request.occurredAt);
    if (!isAiGenerationPurpose(request.purpose)) {
      this.logger.error(
        `Unknown generation purpose '${request.purpose}' for ${request.organizationId}; recorded as sent`,
      );
    }
    const entry = {
      id: request.generationId,
      occurredAt,
      organizationId: request.organizationId,
      userId: request.userId ?? null,
      ticketId: request.ticketId ?? null,
      purpose: request.purpose,
      modelName: request.modelName,
      promptTokens: request.promptTokens,
      completionTokens: request.completionTokens,
      latencyMs: request.latencyMs,
      status: request.status,
      content: request.content ?? null,
      retrievedChunkIds: request.retrievedChunkIds,
      citedChunkIds: request.citedChunkIds,
      attachmentCount: request.attachmentCount,
    };

    let generationId: string;
    try {
      generationId = await this.ledger.record(entry);
    } catch (error) {
      // Answered only once the row is committed, so a failure is the caller's
      // to retry. Another tenant's id never becomes a match, so retrying it
      // can't help.
      if (error instanceof GenerationIdTakenError) {
        throw new RpcException({
          code: status.ALREADY_EXISTS,
          message: error.message,
        });
      }
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: `The ledger could not record generation ${request.generationId}; retry it`,
      });
    }

    // rag-service charged the counter itself, so a threshold its spend crossed
    // is checked here, once the row is committed. Not awaited: the row is
    // written, and a failed check is logged, never the caller's to retry.
    inBackground(
      this.ledger
        .alertOnCounter(request.organizationId)
        .catch((error: unknown) =>
          this.logger.error(
            `Quota threshold check failed for ${request.organizationId}: ${formatErrorMsg(error)}`,
          ),
        ),
    );

    return { generationId };
  }

  /**
   * One voice recording transcribed, for the gateway, which calls it once
   * speech-service has answered. Resolves once the row is committed; a failure
   * is UNAVAILABLE, for the caller to retry with the same id. System callers
   * only; the tenant is the request field.
   *
   * Every field is checked, since nothing about the row is optional: the
   * surface and the language (`TRANSCRIPTION_LANGUAGES`) are closed sets, and the duration is what
   * speech-service accepts (1 ms to 61 s).
   */
  async recordTranscription(
    request: RecordTranscriptionRequest,
    metadata?: Metadata,
  ): Promise<RecordTranscriptionResponse> {
    requireSystem(unpackCallerContext(metadata));
    if (!isTranscriptionSurface(request.surface)) {
      throw invalid(`Unknown surface '${request.surface}' in field 'surface'`);
    }
    for (const [field, value] of [
      ['organization_id', request.organizationId],
      ['transcription_id', request.transcriptionId],
      ['user_id', request.userId],
    ] as const) {
      if (!UUID_PATTERN.test(value)) {
        throw invalid(`'${value}' in field '${field}' is not a UUID`);
      }
    }
    if (request.durationMs < 1 || request.durationMs > MAX_TRANSCRIPTION_MS) {
      throw invalid(
        `Field 'duration_ms' is ${request.durationMs}; it must be 1 to ${MAX_TRANSCRIPTION_MS}`,
      );
    }
    if (!isTranscriptionLanguage(request.language)) {
      throw invalid(
        `'${request.language}' in field 'language' is not a language Whisper detects`,
      );
    }
    const occurredAt = occurredAtOf(request.occurredAt);

    try {
      await this.ledger.recordTranscription({
        id: request.transcriptionId,
        occurredAt,
        organizationId: request.organizationId,
        userId: request.userId,
        surface: request.surface,
        durationMs: request.durationMs,
        language: request.language,
      });
    } catch (error) {
      if (error instanceof GenerationIdTakenError) {
        throw new RpcException({
          code: status.ALREADY_EXISTS,
          message: error.message,
        });
      }
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: `The ledger could not record transcription ${request.transcriptionId}; retry it`,
      });
    }

    return { transcriptionId: request.transcriptionId };
  }

  /**
   * A tenant's budget and billing-cycle start, for rag-service, which charges
   * the quota counter itself and must key it by the real cycle. System callers
   * only; the tenant is the request field.
   */
  async getAiEntitlement(
    request: AiEntitlementRequest,
    metadata?: Metadata,
  ): Promise<AiEntitlementResponse> {
    requireSystem(unpackCallerContext(metadata));
    const { budgetMicros, billingCycleStart, aiModelTier } =
      await this.ledger.entitlement(request.organizationId);

    return {
      budgetMicros: Number(budgetMicros),
      billingCycleStart: toProtoTimestamp(billingCycleStart),
      aiModelTier: toProtoAiModelTier(aiModelTier),
    };
  }

  /**
   * The acceptance loop's other end — `ticket-service` calls this when an agent
   * posts a draft-derived reply.
   *
   * Awaited rather than fire-and-forget, unlike `recordGeneration`: this is an
   * UPDATE to an existing row and the caller needs the classification in its
   * own response. That is precisely why it is a gRPC call rather than an event.
   *
   */
  async recordGenerationOutcome(
    request: RecordGenerationOutcomeRequest,
    metadata?: Metadata,
  ): Promise<RecordGenerationOutcomeResponse> {
    if (
      !request.generationId ||
      !request.resultingMessageId ||
      !request.ticketId
    ) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message:
          'A generation id, a resulting message id and a ticket id are all required',
      });
    }

    const outcome = await this.ledger.recordOutcome(
      {
        generationId: request.generationId,
        resultingMessageId: request.resultingMessageId,
        sentText: request.sentText,
        ticketId: request.ticketId,
      },
      unpackCallerContext(metadata),
    );

    return { outcome: toProtoAiGenerationOutcome(outcome) };
  }

  // ------------------------------------------------- the reads

  /**
   * Spend and quality, from the DAILY ROLLUP.
   *
   * On this controller rather than its own because it reads the ledger's
   * projection and shares nothing else in the service — a second gRPC service
   * for three read RPCs would be a second entry in every client's service map
   * for no boundary it does not already have.
   */
  getAiUsage(
    request: AiUsageRequest,
    metadata?: Metadata,
  ): Promise<AiUsageResponse> {
    return this.analytics.getAiUsage(request, unpackCallerContext(metadata));
  }

  getKnowledgeGaps(
    request: KnowledgeGapsRequest,
    metadata?: Metadata,
  ): Promise<KnowledgeGapsResponse> {
    return this.analytics.getKnowledgeGaps(
      request,
      unpackCallerContext(metadata),
    );
  }

  getDocumentAnalytics(
    request: DocumentAnalyticsRequest,
    metadata?: Metadata,
  ): Promise<DocumentAnalyticsResponse> {
    return this.analytics.getDocumentAnalytics(
      request,
      unpackCallerContext(metadata),
    );
  }

  /**
   * Platform-operated, and the ordering constraint is the whole risk here.
   *
   * This rollup reads rows retention deletes, so it must run BEFORE retention
   * over the same window. Exposed so the recovery path is
   * reachable at all: once retention has eaten the raw rows, a backfill is the
   * only way a mistake in this job can ever be corrected.
   */
  async runAiRollup(
    request: RunAiRollupRequest,
    metadata?: Metadata,
  ): Promise<RunAiRollupResponse> {
    const outcome = await this.runOrBackfill(request);
    this.audit.recordJobRun(unpackCallerContext(metadata), {
      jobName: SCHEDULED_JOBS.LEDGER_DAILY,
      reason: request.reason,
      from: request.from,
      to: request.to,
      organizationId: request.organizationId,
      tenants: outcome.tenants,
      rows: outcome.rows,
    });
    return outcome;
  }

  private async runOrBackfill(
    request: RunAiRollupRequest,
  ): Promise<RunAiRollupResponse> {
    if (request.from && request.to) {
      // A backfill is the rollup's alone: the projection ADDS and can't
      // recompute a range, and flags are a judgment on today's counters.
      const outcome = await this.rollup.backfill(
        new Date(`${request.from}T00:00:00.000Z`),
        new Date(`${request.to}T00:00:00.000Z`),
        request.organizationId,
      );
      return { tenants: outcome.tenants, rows: outcome.rows };
    }

    // **A run by hand is the whole sequence the schedule runs**, so the
    // document counters and flags a dashboard reads move too. Resolved at call
    // time: `SchedulerModule` imports the modules this one belongs to, so a
    // constructor dependency would be a cycle.
    const outcome = await this.modules
      .get(LedgerDailySequence, { strict: false })
      .run({ seedCursor: true });
    if (outcome.failed.length > 0) {
      throw new RpcException({
        code: status.INTERNAL,
        message: `ledger.daily ran, and these steps failed: ${outcome.failed.join(', ')}`,
      });
    }
    return { tenants: outcome.tenants, rows: outcome.rows };
  }

  /**
   * The heartbeat.
   *
   * Every row, unjudged. The staleness decision needs the list of jobs this
   * build EXPECTS, because a job that never ran has no row to return — which is
   * the exact case that made seven uncalled jobs invisible.
   */
  async getAiJobHealth(): Promise<AiJobHealthResponse> {
    const rows = await this.jobHealth.list();

    return {
      items: rows.map((row) => ({
        jobName: row.jobName,
        lastStartedAt: row.lastStartedAt
          ? toProtoTimestamp(row.lastStartedAt)
          : undefined,
        lastSucceededAt: row.lastSucceededAt
          ? toProtoTimestamp(row.lastSucceededAt)
          : undefined,
        lastDurationMs: row.lastDurationMs ?? undefined,
        lastError: row.lastError ?? undefined,
        consecutiveFailures: row.consecutiveFailures,
      })),
    };
  }
}
