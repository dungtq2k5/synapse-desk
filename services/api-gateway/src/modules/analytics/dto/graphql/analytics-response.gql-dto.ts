/**
 * The analytics shapes the GraphQL schema serves.
 *
 * **Analytics is a WHOLE SHAPE, not an entity graph.** The overview is one
 * composed read with its own caching and daily rollups behind it. Decomposing
 * it into resolvable fields would re-run that composition per field, so there
 * are no edges here and `@ResolveField` is deferred permanently rather than
 * "for now".
 *
 * **Four of the ten REST reads appear here; the rule is composition, not
 * parity.** A read earns a GraphQL query when its rows carry entity ids a
 * loader can resolve, or when it is the headline figure a screen opens with.
 * The chart series are buckets and numbers with no entity id in any row —
 * nothing to traverse to, so a query would be a REST call with more syntax and
 * a second cache path.
 *
 * **Every rate carries its denominator, at every level.** A percentage with a
 * hidden denominator is how *"our CSAT is 100%"* reaches a board deck on two
 * responses. There is no bare number to read.
 */

import { DocumentFlagType } from '@synapsedesk/contracts';
import { Field, Float, ID, Int, ObjectType } from '@nestjs/graphql';
import { type GrpcPeer } from '@synapsedesk/grpc-proto';

@ObjectType('Rate')
export class RateResponseGqlDto {
  /** null when the denominator is zero — NOT zero. The two are different facts. */
  @Field(() => Float, { nullable: true })
  rate!: number | null;

  @Field(() => Int)
  numerator!: number;

  @Field(() => Int)
  denominator!: number;
}

@ObjectType('Mean')
export class MeanResponseGqlDto {
  @Field(() => Float, { nullable: true })
  mean!: number | null;

  @Field(() => Int)
  count!: number;
}

@ObjectType('AnalyticsOverview')
export class AnalyticsOverviewResponseGqlDto {
  @Field(() => Int)
  ticketsCreated!: number;

  @Field(() => Int)
  ticketsResolved!: number;

  @Field(() => Int)
  ticketsEscalated!: number;

  @Field(() => Int)
  openTickets!: number;

  @Field(() => RateResponseGqlDto)
  deflection!: RateResponseGqlDto;

  @Field(() => RateResponseGqlDto)
  csat!: RateResponseGqlDto;

  /** Reported apart from the AI figure, always. */
  @Field(() => MeanResponseGqlDto)
  humanFirstResponseSeconds!: MeanResponseGqlDto;

  @Field(() => MeanResponseGqlDto)
  aiFirstResponseSeconds!: MeanResponseGqlDto;

  @Field(() => MeanResponseGqlDto)
  resolutionSeconds!: MeanResponseGqlDto;

  /**
   * The counterweight to `resolutionSeconds`, which can only see tickets that
   * closed and is therefore biased optimistic.
   */
  @Field(() => Float, { nullable: true })
  openTicketMedianAgeSeconds!: number | null;

  /** When the rollups behind this answer ran. */
  @Field(() => Date, { nullable: true })
  computedAt!: Date | null;

  /**
   * **The last day the rollups behind this answer cover**,
   * `YYYY-MM-DD`, or `null` when no rollup has ever run for this tenant.
   *
   * Not the same as `computedAt`, and the gap between them is the diagnosis: a
   * recent `computedAt` beside a `dataThrough` two weeks old means the job runs
   * and finds nothing, while `dataThrough: null` means it has never run at all.
   */
  @Field(() => String, { nullable: true })
  dataThrough!: string | null;
}

/**
 * A leg that did not answer.
 *
 * **Present on every composed read, and never merged into the numbers.** A
 * dashboard where nine tiles render and one names the service that is down is
 * what somebody diagnosing an incident actually needs; a 500 for the whole
 * query, or a silent zero, is not. A zero and a missing leg look identical in a
 * chart and mean opposite things.
 */
@ObjectType('UnavailableBlock')
export class UnavailableBlockResponseGqlDto {
  /** Which leg failed, by service name. The SDL keeps `String`. */
  @Field(() => String)
  source!: GrpcPeer;

  @Field(() => String)
  reason!: string;
}

/**
 * One agent's row, and the read that justifies the whole rule.
 *
 * **`agent` is an edge, not a hydration step.** The REST endpoint resolves
 * names in `analytics.service.ts` as a third leg, called last and
 * unconditionally; here it is `AgentStat.agent`, a field resolver over the
 * users loader that already exists — batched with every other user on the
 * request, and skipped entirely by a client that only wants the numbers. That
 * is GraphQL doing something the REST composition cannot, rather than reaching
 * parity with it.
 *
 * **`fullName` is deliberately absent, and it is the one field that could not
 * stay.** Carrying it would mean running the hydration leg to fill it, which is
 * exactly the round trip the edge exists to avoid — and a client would then
 * have two ways to ask for the same name, one of them unconditionally paid for.
 * `agent { fullName }` is the way.
 */
@ObjectType('AgentStat')
export class AgentStatResponseGqlDto {
  /**
   * The agent's id, flat beside the `agent` edge.
   *
   * Same rule as `Ticket.currentAssigneeId`: a client that only wants the id
   * must not pay a network call for it.
   */
  @Field(() => ID)
  agentId!: string;

  @Field(() => Int)
  assigned!: number;

  @Field(() => Int)
  resolved!: number;

  @Field(() => Int)
  messagesSent!: number;

  @Field(() => MeanResponseGqlDto)
  resolutionSeconds!: MeanResponseGqlDto;

  /** From the AI ledger. Null when that leg was unavailable — see above. */
  @Field(() => RateResponseGqlDto, { nullable: true })
  draftAcceptance!: RateResponseGqlDto | null;
}

@ObjectType('AgentAnalytics')
export class AgentAnalyticsResponseGqlDto {
  @Field(() => [AgentStatResponseGqlDto])
  items!: AgentStatResponseGqlDto[];

  /**
   * **The STALEST leg's coverage**, not the freshest.
   *
   * This spans two schedulers in two services, so one can be days behind the
   * other, and reporting the fresher would let the healthy one vouch for the
   * broken one.
   */
  @Field(() => String, { nullable: true })
  dataThrough!: string | null;

  @Field(() => [UnavailableBlockResponseGqlDto])
  unavailable!: UnavailableBlockResponseGqlDto[];
}

/**
 * One document's retrieval and citation counts.
 *
 * `document` is the edge that gave `ListDocumentsByIds` its first consumer —
 * Nullable, because a rollup row outlives the document it counts:
 * the id stays in `document_daily_stats` after a delete, and a null edge beside
 * a live `title` is the honest rendering of that.
 */
@ObjectType('DocumentUsage')
export class DocumentUsageResponseGqlDto {
  @Field(() => ID)
  documentId!: string;

  /** The title AS THE ROLLUP RECORDED IT — see the class note on staleness. */
  @Field(() => String)
  title!: string;

  @Field(() => Int)
  retrievalCount!: number;

  @Field(() => Int)
  citationCount!: number;

  @Field(() => Int)
  chunkCount!: number;
}

@ObjectType('DocumentAnalytics')
export class DocumentAnalyticsResponseGqlDto {
  @Field(() => [DocumentUsageResponseGqlDto])
  mostCited!: DocumentUsageResponseGqlDto[];

  /**
   * **Two DIFFERENT findings** (RDM Table 27), never merged into one list.
   *
   * A document nothing retrieves is invisible to search; one retrieved and
   * never cited is found and unhelpful. The fixes are opposite — retitle it
   * versus rewrite it — so a combined "unused documents" list would send every
   * reader down the wrong one half the time.
   */
  @Field(() => [DocumentUsageResponseGqlDto])
  neverRetrieved!: DocumentUsageResponseGqlDto[];

  @Field(() => [DocumentUsageResponseGqlDto])
  retrievedNeverCited!: DocumentUsageResponseGqlDto[];

  /** Citation accuracy from `ai_response_feedbacks` — the other service's leg. */
  @Field(() => RateResponseGqlDto, { nullable: true })
  citationAccuracy!: RateResponseGqlDto | null;

  /** See `AgentAnalytics.dataThrough`. */
  @Field(() => String, { nullable: true })
  dataThrough!: string | null;

  @Field(() => [UnavailableBlockResponseGqlDto])
  unavailable!: UnavailableBlockResponseGqlDto[];
}

/** One flagged document. `document` resolves through the documents loader. */
@ObjectType('KnowledgeGapFlag')
export class KnowledgeGapFlagResponseGqlDto {
  @Field(() => ID)
  documentId!: string;

  @Field(() => String)
  documentTitle!: string;

  // Nullable, matching the REST DTO: a flag type this build cannot name is
  // reported as absent rather than as a string the client's union lacks.
  @Field(() => String)
  flagType!: DocumentFlagType;

  @Field(() => String)
  detail!: string;
}

@ObjectType('KnowledgeGaps')
export class KnowledgeGapsResponseGqlDto {
  @Field(() => Int)
  emptyRetrievals!: number;

  @Field(() => Int)
  answeringGenerations!: number;

  /**
   * The rate WITH its denominator — see the file note.
   *
   * `emptyRetrievals` alone is a number nobody can act on: fifty empty
   * retrievals out of sixty is a broken knowledge base and out of fifty
   * thousand is noise.
   *
   * Over ATTACHMENT-FREE answering generations only: a question about a user's
   * own file retrieved nothing correctly, and is not a gap in the corpus.
   */
  @Field(() => RateResponseGqlDto)
  emptyRetrievalRate!: RateResponseGqlDto;

  /**
   * How many answering generations were given a file.
   *
   * **Reported rather than hidden.** Excluding attachment-grounded answers from
   * the rate above fixes the rate and would throw away the signal that says a
   * corpus is being routed around — which is a content-strategy finding, not a
   * rounding error.
   */
  @Field(() => RateResponseGqlDto)
  attachmentGroundedRate!: RateResponseGqlDto;

  /** The part of `emptyRetrievals` the rate above excludes. */
  @Field(() => Int)
  attachmentEmptyRetrievals!: number;

  @Field(() => [KnowledgeGapFlagResponseGqlDto])
  flags!: KnowledgeGapFlagResponseGqlDto[];

  /** See `AgentAnalytics.dataThrough`. */
  @Field(() => String, { nullable: true })
  dataThrough!: string | null;

  @Field(() => [UnavailableBlockResponseGqlDto])
  unavailable!: UnavailableBlockResponseGqlDto[];
}
