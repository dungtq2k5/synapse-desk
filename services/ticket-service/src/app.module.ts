import { Module } from '@nestjs/common';
import {
  ENV_VALIDATION_OPTIONS,
  JetStreamModule,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { ConfigModule } from '@nestjs/config';
import { envValidationSchema } from './common/configs/env.validation';
import { PrismaModule } from './modules/prisma/prisma.module';
import { EventsModule } from './modules/events/events.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthClientModule } from './modules/auth-client/auth-client.module';
import { TicketsModule } from './modules/tickets/tickets.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
import { AssignmentsModule } from './modules/assignments/assignments.module';
import { MessagesModule } from './modules/messages/messages.module';
import { AiModule } from './modules/ai/ai.module';
import { FeedbackModule } from './modules/feedback/feedback.module';
import { OpsModule } from './modules/ops/ops.module';

@Module({
  imports: [
    // The shutdown order, one owner (`ShutdownCoordinator`).
    ShutdownModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envValidationSchema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    }),
    JetStreamModule,
    PrismaModule,
    EventsModule,
    AuthClientModule,
    AuditModule,
    TicketsModule,
    // The read projection over Domain B. No `analytics-service`
    // exists; analytics lives beside the data it reads and the gateway
    // composes across services.
    AnalyticsModule,
    SchedulerModule,
    AssignmentsModule,
    MessagesModule,
    AiModule,
    FeedbackModule,
    OpsModule,
  ],
  // Starts the shutdown from the first hook Nest calls: AppModule's own.
  providers: [ShutdownTrigger],
})
export class AppModule {}
