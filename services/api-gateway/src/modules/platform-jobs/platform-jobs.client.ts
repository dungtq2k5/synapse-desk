import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import {
  AI_LEDGER_SERVICE_NAME,
  AiLedgerServiceClient,
  ANALYTICS_SERVICE_NAME,
  AnalyticsServiceClient,
  fromProtoTimestamp,
  INGESTION_GRPC_CLIENT,
  TICKET_GRPC_CLIENT,
  AUTH_GRPC_CLIENT,
  PLATFORM_SERVICE_NAME,
  PlatformServiceClient,
  NOTIFICATION_GRPC_CLIENT,
  NOTIFICATION_SERVICE_NAME,
  NotificationServiceClient,
  type GrpcPeer,
} from '@synapsedesk/grpc-proto';
import { RequestContext, RequestOrigin } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { BaseGrpcClient } from '../../common/grpc/base-grpc.client';
import { JobRunStatusResponseDto } from './dto/platform-jobs-response.dto';

/**
 * Who is asking for a heartbeat read.
 *
 * Widened from `RequestContext` to include a bare origin. A
 * Prometheus scrape has no user, and `BaseGrpcClient.call` already takes the
 * union for exactly this reason: an unauthenticated caller is a real caller with
 * no identity, not a caller to fabricate one for.
 */
type HeartbeatCaller = RequestContext | RequestOrigin;

/**
 * A run or a backfill recomputes for every organization (or a range of days)
 * before it answers, so it gets minutes, not the shared deadline's seconds: a
 * busy platform's rollup outlasts five, and the answer is the counts the
 * console shows.
 */
const RUN_DEADLINE_MS = 300_000;

/** A heartbeat row plus which service it came from. */
/** A backfill's days, both inclusive, and optionally one organization. */
export type BackfillRange = {
  from: string;
  to: string;
  organizationId?: string;
};

export type ServiceHeartbeats = {
  service: GrpcPeer;
  rows: Omit<JobRunStatusResponseDto, 'health'>[];
};

/**
 * Reads and drives the schedulers in both owning services
 *
 * The heartbeat tables live in `postgres_ticket` and `postgres_ingestion`, one
 * per service, because that is where the jobs run. So "are the jobs healthy" is
 * a two-leg fan-out — and a leg that fails is REPORTED rather than thrown,
 * because "ingestion-service is unreachable" is itself the answer somebody
 * asking this question needs.
 */
@Injectable()
export class PlatformJobsClient extends BaseGrpcClient implements OnModuleInit {
  // The default peer only: each job-health leg names the process it reaches, so a
  // failing auth poll is counted against `auth-service`, not this one.
  protected readonly serviceName = 'ticket-service';

  private readonly logger = new Logger(PlatformJobsClient.name);

  private analyticsService!: AnalyticsServiceClient;
  private ledgerService!: AiLedgerServiceClient;
  private platformService!: PlatformServiceClient;
  private notificationService!: NotificationServiceClient;

  constructor(
    @Inject(TICKET_GRPC_CLIENT) private readonly ticketClient: ClientGrpc,
    @Inject(INGESTION_GRPC_CLIENT) private readonly ingestionClient: ClientGrpc,
    @Inject(AUTH_GRPC_CLIENT) private readonly authClient: ClientGrpc,
    @Inject(NOTIFICATION_GRPC_CLIENT)
    private readonly notificationClient: ClientGrpc,
  ) {
    super();
  }

  onModuleInit(): void {
    this.analyticsService =
      this.ticketClient.getService<AnalyticsServiceClient>(
        ANALYTICS_SERVICE_NAME,
      );
    this.ledgerService = this.ingestionClient.getService<AiLedgerServiceClient>(
      AI_LEDGER_SERVICE_NAME,
    );
    this.platformService = this.authClient.getService<PlatformServiceClient>(
      PLATFORM_SERVICE_NAME,
    );
    this.notificationService =
      this.notificationClient.getService<NotificationServiceClient>(
        NOTIFICATION_SERVICE_NAME,
      );
  }

  async authHeartbeats(context: HeartbeatCaller): Promise<ServiceHeartbeats> {
    const response = await this.call(
      (metadata) => this.platformService.getAuthJobHealth({}, metadata),
      context,
      undefined,
      'auth-service',
    );

    return {
      service: 'auth-service',
      rows: response.items.map((item) => ({
        service: 'auth-service',
        jobName: item.jobName,
        lastStartedAt:
          fromProtoTimestamp(item.lastStartedAt)?.toISOString() ?? null,
        lastSucceededAt:
          fromProtoTimestamp(item.lastSucceededAt)?.toISOString() ?? null,
        lastDurationMs: item.lastDurationMs ?? null,
        lastError: item.lastError ?? null,
        consecutiveFailures: item.consecutiveFailures,
      })),
    };
  }

  /** The FOURTH leg — outbound webhooks made notification-service a
   * scheduled-jobs service, and its heartbeat lives in its own database like
   * every other service's. */
  async notificationHeartbeats(
    context: HeartbeatCaller,
  ): Promise<ServiceHeartbeats> {
    const response = await this.call(
      (metadata) =>
        this.notificationService.getNotificationJobHealth({}, metadata),
      context,
      undefined,
      'notification-service',
    );

    return {
      service: 'notification-service',
      rows: response.items.map((item) => ({
        service: 'notification-service',
        jobName: item.jobName,
        lastStartedAt:
          fromProtoTimestamp(item.lastStartedAt)?.toISOString() ?? null,
        lastSucceededAt:
          fromProtoTimestamp(item.lastSucceededAt)?.toISOString() ?? null,
        lastDurationMs: item.lastDurationMs ?? null,
        lastError: item.lastError ?? null,
        consecutiveFailures: item.consecutiveFailures,
      })),
    };
  }

  async ticketHeartbeats(context: HeartbeatCaller): Promise<ServiceHeartbeats> {
    const response = await this.call(
      (metadata) => this.analyticsService.getJobHealth({}, metadata),
      context,
      undefined,
      'ticket-service',
    );

    return {
      service: 'ticket-service',
      rows: response.items.map((item) => ({
        service: 'ticket-service',
        jobName: item.jobName,
        lastStartedAt:
          fromProtoTimestamp(item.lastStartedAt)?.toISOString() ?? null,
        lastSucceededAt:
          fromProtoTimestamp(item.lastSucceededAt)?.toISOString() ?? null,
        lastDurationMs: item.lastDurationMs ?? null,
        lastError: item.lastError ?? null,
        consecutiveFailures: item.consecutiveFailures,
      })),
    };
  }

  async ingestionHeartbeats(
    context: HeartbeatCaller,
  ): Promise<ServiceHeartbeats> {
    const response = await this.call(
      (metadata) => this.ledgerService.getAiJobHealth({}, metadata),
      context,
      undefined,
      'ingestion-service',
    );

    return {
      service: 'ingestion-service',
      rows: response.items.map((item) => ({
        service: 'ingestion-service',
        jobName: item.jobName,
        lastStartedAt:
          fromProtoTimestamp(item.lastStartedAt)?.toISOString() ?? null,
        lastSucceededAt:
          fromProtoTimestamp(item.lastSucceededAt)?.toISOString() ?? null,
        lastDurationMs: item.lastDurationMs ?? null,
        lastError: item.lastError ?? null,
        consecutiveFailures: item.consecutiveFailures,
      })),
    };
  }

  /** The ticket rollup — now, or over an explicit range. */
  async runTicketRollup(
    context: RequestContext,
    reason: string,
    range?: BackfillRange,
  ): Promise<{ tenants: number; rows: number }> {
    const response = await this.call(
      (metadata) =>
        this.analyticsService.runRollup({ ...range, reason }, metadata),
      context,
      RUN_DEADLINE_MS,
    );

    return {
      tenants: response.tenants,
      rows: response.ticketRows + response.agentRows,
    };
  }

  /** The AI rollup — now, or over an explicit range. */
  async runAiRollup(
    context: RequestContext,
    reason: string,
    range?: BackfillRange,
  ): Promise<{ tenants: number; rows: number }> {
    const response = await this.call(
      (metadata) =>
        this.ledgerService.runAiRollup({ ...range, reason }, metadata),
      context,
      RUN_DEADLINE_MS,
      'ingestion-service',
    );

    return { tenants: response.tenants, rows: response.rows };
  }

  /**
   * Wraps one leg so a failure becomes a REPORTED absence.
   *
   * A 500 because one service is restarting is the least useful possible answer
   * to "are the scheduled jobs running" — the whole question is about what is
   * and is not working.
   */
  async tryLeg<T>(
    source: GrpcPeer,
    leg: () => Promise<T>,
  ): Promise<{ value: T } | { failure: GrpcPeer }> {
    try {
      return { value: await leg() };
    } catch (error) {
      this.logger.warn(`${source} leg failed: ${formatErrorMsg(error)}`);

      return { failure: source };
    }
  }
}
