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
import { AuthClientModule } from './modules/auth-client/auth-client.module';
import { StorageClientModule } from './modules/storage-client/storage-client.module';
import { TicketClientModule } from './modules/ticket-client/ticket-client.module';
import { RagClientModule } from './modules/rag-client/rag-client.module';
import { AiLedgerModule } from './modules/ai-ledger/ai-ledger.module';
import { AiSettingsModule } from './modules/ai-settings/ai-settings.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { PlatformModule } from './modules/platform/platform.module';
import { LimitAlertsModule } from './modules/limit-alerts/limit-alerts.module';
import { IngestionModule } from './modules/ingestion/ingestion.module';
import { ScheduledModule } from './modules/scheduled/scheduled.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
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
    StorageClientModule,
    TicketClientModule,
    RagClientModule,
    AiLedgerModule,
    AiSettingsModule,
    DocumentsModule,
    PlatformModule,
    LimitAlertsModule,
    IngestionModule,
    ScheduledModule,
    SchedulerModule,
    OpsModule,
  ],
  // Starts the shutdown from the first hook Nest calls: AppModule's own.
  providers: [ShutdownTrigger],
})
export class AppModule {}
