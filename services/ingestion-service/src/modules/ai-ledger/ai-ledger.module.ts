import { Module } from '@nestjs/common';
import { createServiceRedis } from '@synapsedesk/nest-common';
import { JobRunsModule } from '../job-runs/job-runs.module';
import { ConfigService } from '@nestjs/config';
import { PrismaModule } from '../prisma/prisma.module';
import { AiAnalyticsModule } from '../analytics/analytics.module';
import { AuthClientModule } from '../auth-client/auth-client.module';
import { AiLedgerService } from './ai-ledger.service';
import { AiLedgerGrpcController } from './ai-ledger-grpc.controller';
import { QuotaAlertService } from './quota-alert.service';
import { QUOTA_REDIS, QuotaCounterService } from './quota-counter.service';

/**
 * The metering layer, built BEFORE anything spends.
 *
 * That ordering is the whole point of putting this at build-order step 2:
 * retrofitting metering across every call site later is far worse than one
 * interface now, and the absence of metering is invisible until a bill arrives.
 */
@Module({
  controllers: [AiLedgerGrpcController],
  // `AiAnalyticsModule` for the three analytics RPCs and the rollup that feeds
  // them — they hang off this controller because they read this
  // module's projection.
  imports: [JobRunsModule, PrismaModule, AuthClientModule, AiAnalyticsModule],
  providers: [
    AiLedgerService,
    QuotaCounterService,
    QuotaAlertService,
    {
      provide: QUOTA_REDIS,
      useFactory: (configService: ConfigService) =>
        createServiceRedis(configService, 'QuotaRedis'),
      inject: [ConfigService],
    },
  ],
  exports: [AiLedgerService, QuotaCounterService, QUOTA_REDIS],
})
export class AiLedgerModule {}
