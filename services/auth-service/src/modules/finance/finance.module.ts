import { Inject, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { PrismaModule } from '../prisma/prisma.module';
import { BillingModule } from '../billing/billing.module';
import { BillingSnapshotJob } from './billing-snapshot.job';
import { BillingSnapshotStore, FINANCE_REDIS } from './billing-snapshot.store';
import { FinanceService } from './finance.service';
import {
  createServiceRedis,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';

/**
 * The platform finance surface.
 *
 * Its own module rather than more methods on `PlatformService`: three of its
 * four sections are local queries with one failure domain and the fourth reads
 * a snapshot with another, which is the same split the two RPCs make.
 *
 * `BillingModule` is imported for `StripeService` alone — the snapshot job is
 * the only thing here that knows Stripe exists.
 */
@Module({
  imports: [PrismaModule, BillingModule],
  providers: [
    FinanceService,
    BillingSnapshotStore,
    BillingSnapshotJob,
    {
      provide: FINANCE_REDIS,
      useFactory: (configService: ConfigService) =>
        createServiceRedis(configService, 'FinanceRedis'),
      inject: [ConfigService],
    },
  ],
  exports: [FinanceService, BillingSnapshotJob, BillingSnapshotStore],
})
export class FinanceModule {
  /**
   * The connection this module OPENED is the connection it closes: with the
   * stores, last (`ShutdownCoordinator`).
   */
  constructor(
    @Inject(FINANCE_REDIS) redis: Redis,
    coordinator: ShutdownCoordinator,
  ) {
    coordinator.register('stores', 'finance redis', () => redis.quit());
  }
}
