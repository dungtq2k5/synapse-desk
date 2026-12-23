import { Injectable, Logger } from '@nestjs/common';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from '@prometheus-io/client';
import { BaseGrpcClient } from '../../common/grpc/base-grpc.client';

/**
 * Label names that must NEVER appear on a metric.
 *
 * **Prometheus creates one time series per unique label combination**, and in a
 * multi-tenant system the tempting labels are the fatal ones:
 *
 * | Label | Series |
 * | :-- | :-- |
 * | `route`, `method`, `status` | tens — fine |
 * | `organizationId` | one per tenant, **per metric, forever** — including deleted tenants |
 * | `userId`, `ticketId`, `documentId` | unbounded |
 *
 * This is not a performance tuning note. It is the single most common way a
 * Prometheus install becomes unusable; it degrades GRADUALLY, so nobody
 * attributes the slowdown to the label somebody added six weeks ago; and the
 * series persist after the tenant is gone, so deleting the customer does not
 * reclaim them.
 *
 * **Per-tenant numbers already have a home.** `ai_generations` and the daily
 * rollups answer *"what did tenant X spend"*. Prometheus answers
 * *"is the system healthy"*. Keeping the question in the store built for it is
 * not a compromise — the rollups are better at it.
 */
export const FORBIDDEN_LABELS = [
  'organizationid',
  'organization_id',
  'orgid',
  'org_id',
  'tenant',
  'tenantid',
  'tenant_id',
  'userid',
  'user_id',
  'sub',
  'email',
  'ticketid',
  'ticket_id',
  'messageid',
  'message_id',
  'documentid',
  'document_id',
  'chunkid',
  'chunk_id',
  'sessionid',
  'session_id',
  'ip',
  'path',
] as const;

/**
 * Refuses a metric definition that carries an unbounded label.
 *
 * **Thrown at construction, so a bad metric fails at BOOT** rather than being
 * discovered when Prometheus falls over weeks later. That timing is the whole
 * value: the cost of a high-cardinality label is paid slowly and by somebody
 * else, which is why a review comment is not a sufficient control.
 */
export function assertLabelsAreBounded(
  metricName: string,
  labelNames: readonly string[],
): void {
  const offending = labelNames.filter((label) =>
    (FORBIDDEN_LABELS as readonly string[]).includes(label.toLowerCase()),
  );

  if (offending.length > 0) {
    throw new Error(
      `Metric '${metricName}' declares unbounded label(s): ${offending.join(', ')}. ` +
        'Prometheus creates one series per unique label combination, so a tenant ' +
        'or resource id makes the series count unbounded and permanent. Per-tenant ' +
        'figures belong in the rollups, not here.',
    );
  }
}

/**
 * The gateway's metrics.
 *
 * **Served on a SEPARATE listener** (see `metrics.server.ts`), never as a route
 * on the public app. The spec says "not via Nginx", and a distinct port bound to
 * the internal interface makes that structural rather than a config rule Nginx
 * has to keep enforcing correctly forever. A metrics endpoint reachable from the
 * internet is an inventory of your traffic, error rates and queue depths.
 */
@Injectable()
export class MetricsRegistry {
  private readonly logger = new Logger(MetricsRegistry.name);

  readonly registry = new Registry();

  /** RED metrics — the baseline. */
  readonly httpRequests: Counter<'route' | 'method' | 'status'>;
  readonly httpDuration: Histogram<'route' | 'method' | 'status'>;

  /** Where cross-service latency actually shows up. */
  readonly grpcDuration: Histogram<'peer' | 'code'>;

  /** Currently invisible without this. */
  readonly websocketConnections: Gauge<never>;
  readonly websocketEvents: Counter<'event'>;

  /**
   * Socket handshakes refused, by `reason`: one of the three limits (`flood`,
   * `failed-handshakes`, `per-user`), `unauthenticated`,
   * `organization-unavailable` (a frozen or closed workspace), or
   * `service-unavailable` (the status couldn't be read). What an alert on the
   * shed would read.
   */
  readonly websocketHandshakesRefused: Counter<'reason'>;

  /**
   * Resend inbound-webhook deliveries, by outcome — **one metric, one label,
   * several questions.** Every exit of `ResendInboundService` counts itself
   * once.
   *
   * | Series | Answers |
   * | :--- | :--- |
   * | `rejected_signature` > 0 | the webhook secret is wrong, or somebody unsigned is calling — certain, and it blocks all mail |
   * | every series flat for N hours | Resend is not calling **at all** — MX record, webhook disabled, or a failed deploy |
   * | `fetch_failed` > 0 | the mail could not be read back from Resend — a wrongly scoped `RESEND_GATEWAY_API_KEY` looks like this on every mail |
   * | `invalid_payload` > 0 | a mail Resend reported failed the DTO's bounds and was dropped |
   * | `no_raw_body` > 0 | `rawBody: true` is missing from THIS service's `NestFactory` — our misconfiguration, not a caller's |
   * | `ignored_event` | a verified event that is not `email.received` |
   * | an `InboundOutcome` (`TICKET_CREATED`, `UNROUTABLE_ADDRESS`, …) | what `accept()` decided |
   *
   * **The second question is invisible in the first**, which is why these are
   * one metric with a label rather than a single rejection counter: a
   * `rejected_signature` count of zero is what a healthy system and a silent
   * sender have in common.
   *
   * Note what this does NOT give you by itself — a scrape. The counter is
   * retained on `/metrics` for whatever collector reads it.
   */
  readonly inboundEmailWebhook: Counter<'outcome'>;
  /**
   * Refreshes by outcome: `rotated`, `reanswered` (a rotated token presented
   * again within its window), `replayed` (presented again outside it, the
   * family revoked), `refused` (any other 401) and `failed` (no answer from
   * auth). A burst of `reanswered` or `replayed` is the signal; which account,
   * the log line and the audit row say, never a label.
   */
  readonly authRefresh: Counter<'outcome'>;

  /** Browser errors reported to `POST /client-errors`, by kind. */
  readonly clientErrors: Counter<'kind'>;

  /**
   * Transcriptions whose `ai_transcriptions` row the gateway could not write.
   * The person kept their text; the usage tile undercounts by this much.
   * `TranscriptionLedgerFailures` alerts on any increase.
   */
  readonly transcriptionLedgerFailures: Counter<never>;

  /**
   * **The one worth building first**.
   *
   * Specifies a staleness alert over the `job_runs` heartbeat, and
   * exporting that table as a gauge turns it into a two-line Prometheus rule:
   *
   * ```txt
   * time() - job_last_success_timestamp_seconds{scheduled_job="ledger.daily"} > 172800
   * ```
   *
   * which fires for *"it broke"* and *"it was never wired"* alike — the two
   * cases that were indistinguishable, and equally bad, when seven jobs sat
   * uncalled.
   */
  readonly jobLastSuccess: Gauge<'scheduled_job' | 'owner_service'>;
  readonly outboxEntries: Gauge<'owner_service'>;
  readonly outboxOldestAge: Gauge<'owner_service'>;
  readonly outboxDeadEntries: Gauge<'owner_service'>;

  constructor() {
    // Process-level metrics: heap, event-loop lag, GC. Cheap, fixed
    // cardinality, and the first thing anyone wants when a pod is misbehaving.
    collectDefaultMetrics({ register: this.registry });

    this.httpRequests = this.counter({
      name: 'http_requests_total',
      help: 'HTTP requests, by route template, method and status.',
      labelNames: ['route', 'method', 'status'],
    });

    this.httpDuration = this.histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request duration, by route template, method and status.',
      labelNames: ['route', 'method', 'status'],
      // Tuned to this API rather than left at the default: most calls are a
      // gRPC hop plus a query, so the interesting resolution is 10ms-1s and
      // the default buckets spend half their range above 5s.
      buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    });

    this.grpcDuration = this.histogram({
      name: 'grpc_client_duration_seconds',
      help: 'Outbound gRPC call duration, by peer and status code.',
      // No `method` label — see `GrpcDurationMetric` in `base-grpc.client.ts`.
      // It is not reachable from the one place every call passes through, and a
      // label that reads `unknown` for most calls is worse than an absent one.
      labelNames: ['peer', 'code'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    });

    this.websocketConnections = this.gauge({
      name: 'websocket_connections',
      help: 'Currently connected WebSocket clients on this instance.',
      labelNames: [],
    });

    this.websocketEvents = this.counter({
      name: 'websocket_events_total',
      help: 'WebSocket events relayed, by event name.',
      // `event` and NOT `ticket` — the event names are a fixed enum
      // (`REALTIME_EVENTS`), so the cardinality is the size of that object.
      labelNames: ['event'],
    });

    this.websocketHandshakesRefused = this.counter({
      name: 'websocket_handshakes_refused_total',
      help: 'WebSocket handshakes refused, by reason.',
      // A fixed set of six, never an address or a user.
      labelNames: ['reason'],
    });

    this.clientErrors = this.counter({
      name: 'client_errors_total',
      help: 'Browser errors reported by the web, by kind.',
      // Bounded: `CLIENT_ERROR_KINDS`, validated before the increment.
      labelNames: ['kind'],
    });

    this.transcriptionLedgerFailures = this.counter({
      name: 'transcription_ledger_failures_total',
      help: 'Transcriptions whose ledger row could not be written.',
      labelNames: [],
    });

    this.inboundEmailWebhook = this.counter({
      name: 'inbound_email_webhook_total',
      help: 'Inbound-email webhook requests, by outcome.',
      // Bounded: the five `ResendWebhookOutcome` values plus the seven
      // `InboundOutcome` values, both enums, and every increment site is in
      // `ResendInboundService`.
      labelNames: ['outcome'],
    });

    this.authRefresh = this.counter({
      name: 'auth_refresh_total',
      help: 'Token refreshes, by outcome.',
      // Bounded: the five `RefreshOutcome` values, set in one place.
      labelNames: ['outcome'],
    });

    // rag-service's AI-spend outbox, refreshed on scrape. Labeled even with
    // one owner: prom-client exports a label-less gauge as 0 when it has no
    // value, and these must be absent when rag-service can't be read.
    this.outboxEntries = this.gauge({
      name: 'ai_spend_outbox_entries',
      help: 'AI spend entries waiting in rag-service for the ledger to commit them.',
      labelNames: ['owner_service'],
    });
    this.outboxOldestAge = this.gauge({
      name: 'ai_spend_outbox_oldest_age_seconds',
      help: 'How long the oldest waiting AI spend entry has waited, in seconds.',
      labelNames: ['owner_service'],
    });
    this.outboxDeadEntries = this.gauge({
      name: 'ai_spend_outbox_dead_entries',
      help: 'AI spend entries the ledger refused, waiting for an operator.',
      labelNames: ['owner_service'],
    });

    this.jobLastSuccess = this.gauge({
      name: 'job_last_success_timestamp_seconds',
      help: 'Unix timestamp of the last successful run of a scheduled job.',
      labelNames: ['scheduled_job', 'owner_service'],
    });

    // **The one static wiring in the gateway**, here rather than threaded
    // through twenty gRPC client constructors — see `BaseGrpcClient.durations`
    // for why. Last in the constructor because it hands out a metric the lines
    // above create.
    BaseGrpcClient.useMetrics(this.grpcDuration);
  }

  scrape(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  // Every constructor goes through one of these three, so there is no way to
  // register a metric that skipped the cardinality check.

  private counter<T extends string>(config: {
    name: string;
    help: string;
    labelNames: readonly T[];
  }): Counter<T> {
    assertLabelsAreBounded(config.name, config.labelNames);

    return new Counter({
      ...config,
      labelNames: [...config.labelNames],
      registers: [this.registry],
    });
  }

  private gauge<T extends string>(config: {
    name: string;
    help: string;
    labelNames: readonly T[];
  }): Gauge<T> {
    assertLabelsAreBounded(config.name, config.labelNames);

    return new Gauge({
      ...config,
      labelNames: [...config.labelNames],
      registers: [this.registry],
    });
  }

  private histogram<T extends string>(config: {
    name: string;
    help: string;
    labelNames: readonly T[];
    buckets?: number[];
  }): Histogram<T> {
    assertLabelsAreBounded(config.name, config.labelNames);

    return new Histogram({
      ...config,
      labelNames: [...config.labelNames],
      registers: [this.registry],
    });
  }
}
