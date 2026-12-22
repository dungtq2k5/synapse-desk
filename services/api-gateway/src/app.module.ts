import { OriginMiddleware } from './common/middleware/origin.middleware';
import { JsonBodyMiddleware } from './common/middleware/json-body.middleware';
import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import {
  ENV_VALIDATION_OPTIONS,
  ShutdownCoordinator,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { ConfigService, ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { getThrottlerConfig } from './common/config/throttler.config';
import { SmartThrottlerGuard } from './common/guards/smart-throttler.guard';
import { OrganizationStatusInterceptor } from './common/interceptors/organization-status.interceptor';
import { OrganizationStatusModule } from './common/organization-status/organization-status.module';
import { CacheModule } from './common/cache/cache.module';
import { InboundEmailModule } from './modules/inbound-email/inbound-email.module';
import { GraphqlApiModule } from './common/graphql/graphql.module';
import { AuthModule } from './modules/auth/auth.module';
import { envValidationSchema } from './common/config/env.validation';
import { UsersModule } from './modules/users/users.module';
import { OtpModule } from './modules/otp/otp.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { HealthModule } from './modules/health/health.module';
import { DepartmentsModule } from './modules/departments/departments.module';
import { SessionsModule } from './modules/sessions/sessions.module';
import { RolesModule } from './modules/roles/roles.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { PlatformModule } from './modules/platform/platform.module';
import { PlatformJobsModule } from './modules/platform-jobs/platform-jobs.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { ChatModule } from './modules/chat/chat.module';
import { FeedbackModule } from './modules/feedback/feedback.module';
import { ClientErrorsModule } from './modules/client-errors/client-errors.module';
import { AuditLogsModule } from './modules/audit-logs/audit-logs.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { IngestionJobsModule } from './modules/ingestion-jobs/ingestion-jobs.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { WebhookEndpointsModule } from './modules/webhook-endpoints/webhook-endpoints.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { KnowledgeModule } from './modules/knowledge/knowledge.module';
import { BillingModule } from './modules/billing/billing.module';
import { TicketGrpcModule } from './common/grpc/ticket-grpc.module';
import { IngestionGrpcModule } from './common/grpc/ingestion-grpc.module';
import { RagGrpcModule } from './common/grpc/rag-grpc.module';
import { SpeechGrpcModule } from './common/grpc/speech-grpc.module';
import { TranscriptionsModule } from './modules/transcriptions/transcriptions.module';
import { API_VERSION } from './modules/health/ops-routes';
import { NotificationGrpcModule } from './common/grpc/notification-grpc.module';
import { MetricsModule } from './modules/metrics/metrics.module';

@Module({
  imports: [
    // The shutdown order, one owner (`ShutdownCoordinator`).
    ShutdownModule,
    ConfigModule.forRoot({
      isGlobal: true, // Makes ConfigService available globally
      validationSchema: envValidationSchema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService, ShutdownCoordinator],
      useFactory: getThrottlerConfig,
    }),

    OrganizationStatusModule,
    // The shared cache, its `@InvalidateCache` interceptor and the NATS
    // eviction consumer. Registered here rather than left to the
    // feature modules that cache reads, because the interceptor is global and
    // the consumer is a subscription the app must hold whether or not any
    // particular feature module was imported.
    CacheModule,
    // Resend's inbound webhook. The gateway is the email adapter; no other
    // service knows what an inbound email is.
    InboundEmailModule,
    // The single channel to ticket-service, `@Global` because Domain B's surface
    // spans several gateway modules and all of them must share one.
    //
    // Registered here rather than from a feature module because there is no
    // ticket feature module yet -- `realtime` is A consumer, not THE consumer,
    // and owning the registration there would misname the relationship.
    TicketGrpcModule,
    IngestionGrpcModule,
    RagGrpcModule,
    SpeechGrpcModule,
    NotificationGrpcModule,
    AuthModule,

    // ORDER MATTERS for everything mounted under /users.
    //
    // Nest matches routes in REGISTRATION order, and registration order is
    // module import order. `UserAdminController` declares `/users/:id`, which
    // matches `/users/invitations` and `/users/<uuid>/sessions` equally well —
    // so any module owning a LITERAL segment under /users must be imported
    // before UsersModule, or its routes are swallowed and ParseUUIDPipe turns
    // them into a 400 that looks like a client bug.
    //
    // This is not hypothetical: adding `/users/:id` broke `GET
    // /users/invitations` until these two lines were swapped.
    InvitationsModule,
    SessionsModule,
    UsersModule,

    OtpModule,
    DepartmentsModule,
    RolesModule,
    OrganizationsModule,
    PlatformModule,
    PlatformJobsModule,
    TicketsModule,
    ChatModule,
    FeedbackModule,
    ClientErrorsModule,
    AuditLogsModule,
    DocumentsModule,
    IngestionJobsModule,
    NotificationsModule,
    WebhookEndpointsModule,
    AnalyticsModule,
    KnowledgeModule,
    TranscriptionsModule,
    BillingModule,
    RealtimeModule,
    HealthModule,
    MetricsModule,

    // The read surface for the SPA. REST is not deprecated by it;
    // both are permanent, with different jobs. See the module for the rest.
    GraphqlApiModule,
  ],
  providers: [
    // Starts the shutdown from the first hook Nest calls: AppModule's own.
    ShutdownTrigger,
    // Global, so a route added later is rate-limited by DEFAULT. Registering it
    // per-controller would mean the one someone forgets is the one with no
    // limit — and that is reliably the interesting one.
    { provide: APP_GUARD, useClass: SmartThrottlerGuard },
    // An INTERCEPTOR, not a guard: global guards run before route-level ones,
    // so this would execute before JwtAuthGuard had resolved the caller and
    // would have no tenant to gate on. Interceptors run after every guard.
    { provide: APP_INTERCEPTOR, useClass: OrganizationStatusInterceptor },
  ],
})
export class AppModule implements NestModule {
  /**
   * **Registered here rather than in a composition root**, because there are
   * two of them — `main.ts` and `test/utils/bootstrap.ts` — and anything
   * wired in only the first is invisible to every e2e suite. Both import this
   * module, so both get this.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(OriginMiddleware).forRoutes('*');
    // Every body is JSON but the one upload: `POST /transcriptions` takes a
    // multipart recording, and checks its own content type.
    consumer
      .apply(JsonBodyMiddleware)
      .exclude({
        path: 'transcriptions',
        method: RequestMethod.POST,
        version: API_VERSION,
      })
      .forRoutes('*');
  }
}
