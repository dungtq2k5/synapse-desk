import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { SCHEDULER_QUEUE } from '@synapsedesk/contracts';
import { AnalyticsModule } from '../analytics/analytics.module';
import { PrismaModule } from '../prisma/prisma.module';
import { JobRunsModule } from '../job-runs/job-runs.module';
import { AiClientModule } from '../ai-client/ai-client.module';
import { StorageClientModule } from '../storage-client/storage-client.module';
import { MessagesModule } from '../messages/messages.module';
import { OutageRetries } from './outage-retries';
import { SchedulerProcessor } from './scheduler.processor';
import { SchedulerRegistrar } from '@synapsedesk/nest-common';
import type { Queue } from 'bullmq';

/**
 * The clock for `TicketRollupJob`.
 *
 * Without it the rollup tables were never written and all six analytics
 * endpoints answered zero, correctly, from empty tables.
 *
 * `BullModule.forRoot` is NOT registered here — `AnalyticsModule` already owns
 * it for this service, and a second root would open a second Redis connection
 * with its own configuration to drift.
 */
@Module({
  imports: [
    BullModule.registerQueue({ name: SCHEDULER_QUEUE.ticket }),
    // Where the job lives. This module supplies only the clock.
    AnalyticsModule,
    PrismaModule,
    JobRunsModule,
    // The two clients the hourly retries call ingestion-service through.
    AiClientModule,
    StorageClientModule,
    // Whose lost answers the minute's run hands over.
    MessagesModule,
  ],
  providers: [
    SchedulerProcessor,
    {
      // The shared registrar, bound to this service's queue and jobs.
      provide: SchedulerRegistrar,
      useFactory: (queue: Queue) => new SchedulerRegistrar(queue, 'ticket'),
      inject: [getQueueToken(SCHEDULER_QUEUE.ticket)],
    },
    OutageRetries,
  ],
})
export class SchedulerModule {}
