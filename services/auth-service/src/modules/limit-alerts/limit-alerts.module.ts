import { Inject, Module } from '@nestjs/common';
import type Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import { systemContext } from '@synapsedesk/contracts';
import {
  createServiceRedis,
  JetStreamPublisher,
  LimitAlertGenerations,
  LimitAlertPublisher,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';

/**
 * This service's Redis: the alarm LEVELS, and the sign-up attempt notice's
 * per-address window.
 */
export const LIMIT_ALERT_REDIS = Symbol('AUTH_LIMIT_ALERT_REDIS');

/** The level alarm for seats — the one dimension auth counts. */
@Module({
  imports: [PrismaModule],
  providers: [
    {
      provide: LimitAlertGenerations,
      useFactory: (prisma: PrismaService) =>
        new LimitAlertGenerations(
          (organizationId) =>
            prisma.scoped(systemContext(organizationId)).limitAlertGeneration,
        ),
      inject: [PrismaService],
    },
    {
      provide: LIMIT_ALERT_REDIS,
      useFactory: (configService: ConfigService) =>
        createServiceRedis(configService, 'LimitAlertRedis'),
      inject: [ConfigService],
    },
    {
      provide: LimitAlertPublisher,
      useFactory: (
        redis: Redis,
        generations: LimitAlertGenerations,
        jetstream: JetStreamPublisher,
      ) => new LimitAlertPublisher(redis, generations, jetstream),
      inject: [LIMIT_ALERT_REDIS, LimitAlertGenerations, JetStreamPublisher],
    },
  ],
  exports: [LimitAlertPublisher, LimitAlertGenerations, LIMIT_ALERT_REDIS],
})
export class LimitAlertsModule {
  /**
   * The connection this module OPENED is the connection it closes: with the
   * stores, last (`ShutdownCoordinator`).
   */
  constructor(
    @Inject(LIMIT_ALERT_REDIS) redis: Redis,
    coordinator: ShutdownCoordinator,
  ) {
    coordinator.register('stores', 'limit-alert redis', () => redis.quit());
  }
}
