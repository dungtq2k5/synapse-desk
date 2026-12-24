import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SCHEDULER_QUEUE } from '@synapsedesk/contracts';
import { InvitationsModule } from '../invitations/invitations.module';
import { UsersModule } from '../users/users.module';
import { FinanceModule } from '../finance/finance.module';
import { JobRunsModule } from '../job-runs/job-runs.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ExpiredRecordsPruner } from '../sessions/expired-records.job';
import { SchedulerProcessor } from './scheduler.processor';
import { SchedulerRegistrar } from '@synapsedesk/nest-common';
import type { Queue } from 'bullmq';

/**
 * auth-service's scheduler.
 *
 * **Replaces `@nestjs/schedule`, which this service was the last user of.** Two
 * `@Cron` jobs fired once per pod; both were idempotent deletes, so the impact
 * was duplicated work rather than wrong data. The reason to change was that a
 * codebase with two scheduling mechanisms grows a third — whoever adds the next
 * job copies whichever they find first.
 *
 * `BullModule.forRootAsync` IS registered here, unlike in ticket-service and
 * ingestion-service: this service had no queue at all before, so there is no
 * existing root to share.
 */
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: {
          url: configService.getOrThrow<string>('REDIS_URL'),
          db: configService.get<number>('REDIS_DB') ?? 0,
        },
      }),
    }),
    BullModule.registerQueue({ name: SCHEDULER_QUEUE.auth }),
    PrismaModule,
    JobRunsModule,
    InvitationsModule,
    UsersModule,
    FinanceModule,
  ],
  providers: [
    ExpiredRecordsPruner,
    SchedulerProcessor,
    {
      // The shared registrar, bound to this service's queue and jobs.
      provide: SchedulerRegistrar,
      useFactory: (queue: Queue) => new SchedulerRegistrar(queue, 'auth'),
      inject: [getQueueToken(SCHEDULER_QUEUE.auth)],
    },
  ],
  exports: [ExpiredRecordsPruner],
})
export class SchedulerModule {}
