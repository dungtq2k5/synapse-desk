/**
 * @file The analytics response shapes. **REST only.**
 *
 * Three of these — `RateResponseDto`, `MeanResponseDto` and `OverviewResponseDto` — have GraphQL
 * counterparts in `./graphql/`, checked against them by
 * `analytics-response.contract.spec.ts`. Everything below `OverviewResponseDto` is the
 * chart series, which the schema does not serve at all: the schema keeps
 * analytics a whole-shape read rather than a resolvable graph.
 *
 * **Every rate carries its denominator, at every level.** A percentage with a
 * hidden denominator is how *"our CSAT is 100%"* reaches a board deck on two
 * responses, and the shape here makes that impossible to do accidentally: there
 * is no bare number to read.
 */

import {
  AiModelTier,
  ExportKind,
  ExportStatus,
  DocumentFlagType,
} from '@synapsedesk/contracts';
import { type GrpcPeer } from '@synapsedesk/grpc-proto';

export class RateResponseDto {
  /** null when the denominator is zero — NOT zero. The two are different facts. */
  rate!: number | null;
  numerator!: number;
  denominator!: number;
}

export class MeanResponseDto {
  mean!: number | null;
  count!: number;
}

export class OverviewResponseDto {
  ticketsCreated!: number;
  ticketsResolved!: number;
  ticketsEscalated!: number;
  openTickets!: number;
  deflection!: RateResponseDto;
  csat!: RateResponseDto;
  /** Reported apart from the AI figure, always. */
  humanFirstResponseSeconds!: MeanResponseDto;
  aiFirstResponseSeconds!: MeanResponseDto;
  resolutionSeconds!: MeanResponseDto;
  /**
   * The counterweight to `resolutionSeconds`, which can only see tickets that
   * closed and is therefore biased optimistic.
   */
  openTicketMedianAgeSeconds!: number | null;
  /** When the rollups behind this answer ran. */
  computedAt!: Date | null;
  /**
   * **The last day the rollups behind this answer cover**,
   * `YYYY-MM-DD`, or `null` when no rollup has ever run for this tenant.
   *
   * Not the same as `computedAt`, and the gap between them is the diagnosis: a
   * recent `computedAt` beside a `dataThrough` two weeks old means the job runs
   * and finds nothing, while `dataThrough: null` means it has never run at all.
   * A dashboard of zeros looks identical in both cases without this field —
   * which is how seven scheduled jobs sat uncalled and nothing complained.
   */
  dataThrough!: string | null;
}

export class DeflectionPointResponseDto {
  day!: string;
  deflection!: RateResponseDto;
  chatConversations!: number;
  chatResolvedWithoutEscalation!: number;
}

export class DeflectionResponseDto {
  points!: DeflectionPointResponseDto[];
  total!: RateResponseDto;
  /** See `OverviewResponseDto.dataThrough`. */
  dataThrough!: string | null;
}

export class ResponseTimePointResponseDto {
  day!: string;
  humanFirstResponseSeconds!: MeanResponseDto;
  aiFirstResponseSeconds!: MeanResponseDto;
  resolutionSeconds!: MeanResponseDto;
}

export class ResponseTimesResponseDto {
  points!: ResponseTimePointResponseDto[];
  humanTotal!: MeanResponseDto;
  aiTotal!: MeanResponseDto;
  resolutionTotal!: MeanResponseDto;
  /** See `OverviewResponseDto.dataThrough`. */
  dataThrough!: string | null;
}

export class VolumePointResponseDto {
  day!: string;
  created!: number;
  resolved!: number;
  escalated!: number;
}

export class VolumeBreakdownResponseDto {
  key!: string;
  count!: number;
}

export class VolumeResponseDto {
  points!: VolumePointResponseDto[];
  byStatus!: VolumeBreakdownResponseDto[];
  byPriority!: VolumeBreakdownResponseDto[];
  bySource!: VolumeBreakdownResponseDto[];
  /** See `OverviewResponseDto.dataThrough`. */
  dataThrough!: string | null;
}

export class SatisfactionPointResponseDto {
  day!: string;
  csat!: RateResponseDto;
  citationAccuracy!: RateResponseDto;
}

export class SatisfactionResponseDto {
  points!: SatisfactionPointResponseDto[];
  csatTotal!: RateResponseDto;
  citationAccuracyTotal!: RateResponseDto;
  /** See `OverviewResponseDto.dataThrough`. */
  dataThrough!: string | null;
}

export class AiUsageSliceResponseDto {
  purpose!: string;
  modelName!: string;
  generations!: number;
  promptTokens!: number;
  completionTokens!: number;
  costMicros!: number;
  latencyMs!: MeanResponseDto;
  failureRate!: RateResponseDto;
}

export class AiUsagePointResponseDto {
  day!: string;
  generations!: number;
  costMicros!: number;
}

export class AiUsageResponseDto {
  points!: AiUsagePointResponseDto[];
  /** **The per-purpose split is the point** — where the budget actually goes. */
  byPurpose!: AiUsageSliceResponseDto[];
  byModel!: AiUsageSliceResponseDto[];
  totalCostMicros!: number;
  totalGenerations!: number;
  monthlyBudgetMicros!: number;
  aiModelTier!: AiModelTier;
  draftAcceptance!: RateResponseDto;
  emptyRetrievalRate!: RateResponseDto;
  computedAt!: Date | null;
  /** See `OverviewResponseDto.dataThrough`. */
  dataThrough!: string | null;
  /**
   * Voice recordings transcribed in the CURRENT billing cycle, whatever range
   * was asked for: the tile reads "this cycle".
   */
  totalTranscriptions!: number;
  /** Their audio, in milliseconds; the tile shows minutes. */
  totalTranscriptionMs!: number;
  /** When the current billing cycle began: the tile's "since Oct 1, 2026". */
  billingCycleStart!: Date;
  /**
   * What the allowance gate has charged this billing cycle, in micros — the
   * allowance's spend, read live. `totalCostMicros` is the chosen range's.
   * Null when the counter couldn't be read: unknown, not zero.
   */
  cycleSpentMicros!: number | null;
  /** The plan, as the usage page names it. */
  planName!: string;
  /**
   * When the allowance resets: the invoice period's end, or a month after the
   * cycle start for an organization with no period.
   */
  cycleResetsAt!: Date;
}

/**
 * An agent row, with the name hydrated at this layer.
 *
 * ticket-service stores an agent id and has never known a display name (RDM
 * `auth-service` is a NAME SOURCE here, not an analytics source — the
 * distinction the ownership map blurs.
 */
export class AgentStatResponseDto {
  agentId!: string;
  /** null when the id could not be resolved — a deleted user, or a lookup that failed. */
  fullName!: string | null;
  assigned!: number;
  resolved!: number;
  messagesSent!: number;
  resolutionSeconds!: MeanResponseDto;
  /** From the AI ledger. null when that leg was unavailable. */
  draftAcceptance!: RateResponseDto | null;
}

/**
 * A block that could not be produced.
 *
 * **A dashboard where nine tiles render and one says "unavailable" is far more
 * useful than a 500**, and it is what someone diagnosing an incident actually
 * needs: the failure is localized to a service rather than to "analytics".
 */
export class UnavailableBlockResponseDto {
  /** Which leg failed, by service name. */
  source!: GrpcPeer;
  reason!: string;
}

export class AgentAnalyticsResponseDto {
  items!: AgentStatResponseDto[];

  /**
   * **The last day the underlying rollups cover**, `YYYY-MM-DD`,
   * or `null` when nothing has ever been rolled up.
   *
   * This endpoint spans more than one service, so it reports the STALEST leg:
   * a composed answer is only as fresh as its oldest input, and reporting the
   * freshest would let one healthy service vouch for a broken one.
   */
  dataThrough!: string | null;

  /** Which legs could not be reached. Empty when everything answered. */
  unavailable!: UnavailableBlockResponseDto[];
}

export class KnowledgeGapFlagResponseDto {
  documentId!: string;
  documentTitle!: string;
  flagType!: DocumentFlagType;
  detail!: string;
}

export class KnowledgeGapsResponseDto {
  emptyRetrievals!: number;
  answeringGenerations!: number;
  /**
   * Over ATTACHMENT-FREE answering generations only.
   *
   * `emptyRetrievals` above stays the total, so the two read together: a
   * question about a user's own file retrieved nothing correctly, and is not a
   * gap in the corpus.
   */
  emptyRetrievalRate!: RateResponseDto;
  /** How many answering generations were given a file — reported, not hidden. */
  attachmentGroundedRate!: RateResponseDto;
  /** The part of `emptyRetrievals` the rate above excludes. */
  attachmentEmptyRetrievals!: number;
  flags!: KnowledgeGapFlagResponseDto[];
  /** See `AgentAnalyticsResponseDto.dataThrough`. */
  dataThrough!: string | null;
  unavailable!: UnavailableBlockResponseDto[];
}

export class DocumentUsageResponseDto {
  documentId!: string;
  title!: string;
  retrievalCount!: number;
  citationCount!: number;
  chunkCount!: number;
}

export class DocumentAnalyticsResponseDto {
  mostCited!: DocumentUsageResponseDto[];
  /** **Two DIFFERENT findings** (RDM Table 27), never merged into one list. */
  neverRetrieved!: DocumentUsageResponseDto[];
  retrievedNeverCited!: DocumentUsageResponseDto[];
  /** Citation accuracy from `ai_response_feedbacks` — the other service's leg. */
  citationAccuracy!: RateResponseDto | null;
  /** See `AgentAnalyticsResponseDto.dataThrough`. */
  dataThrough!: string | null;
  unavailable!: UnavailableBlockResponseDto[];
}

/**
 * A download descriptor for one export.
 *
 * Was `AnalyticsExportResponseDto`, renamed before any client generated a type
 * from it — the export family carries `TICKET` and `AUDIT_LOG` kinds that read
 * live tables and are not analytics (known-gaps #9). The Swagger schema name is
 * the one client-visible part of that rename, which is why it happened now
 * rather than later. Part of the pre-client clearing — see `PaginationDto`.
 */
export class ExportResponseDto {
  id!: string;
  status!: ExportStatus;
  kind!: ExportKind;
  rowCount!: number | null;
  /**
   * The newest rollup run behind the file — the disputed-number guard.
   *
   * Two people exporting "last quarter" a week apart can see whether the data
   * was recomputed between them rather than guessing.
   */
  rollupComputedAt!: Date | null;
  /**
   * Present only while READY, and minted per request.
   *
   * A signed URL to a tenant's full ticket history is a credential, so it is
   * never stored — which is also why polling twice yields two different URLs.
   */
  downloadUrl!: string | null;
  error!: string | null;
  createdAt!: Date;
  completedAt!: Date | null;
}
