import { Inject, Module, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';
import {
  JetStreamPublisher,
  LimitAlertPublisher,
  ShutdownCoordinator,
  logRedisErrors,
} from '@synapsedesk/nest-common';
import { PrismaModule } from '../prisma/prisma.module';
import { IngestionGenerationStore } from './generation.store';

/** The Redis this service's alarm LEVELS live in. */
export const LIMIT_ALERT_REDIS = Symbol('LIMIT_ALERT_REDIS');

/**
 * The level alarm for the two dimensions this service owns.
 *
 * Storage and document count are counted here, so they are alerted here — the
 * same split as the platform usage surface, for the same reason: the number is
 * already in hand at the enforcement point and a sweep would be a second source
 * of it.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    IngestionGenerationStore,
    {
      provide: LIMIT_ALERT_REDIS,
      useFactory: (configService: ConfigService) =>
        logRedisErrors(
          new Redis(configService.getOrThrow<string>('REDIS_URL'), {
            // **The SAME logical database the rest of this service's keys live
            // in.** Omitting it lands on db 0, which happens to be where auth
            // also lands under the current config — so the alarm worked, and
            // would have stopped working the day somebody set `REDIS_DB`, with
            // the symptom being alerts that re-fire forever because the level
            // was written to a database nothing reads.
            db: configService.get<number>('REDIS_DB') ?? 0,
            // Two retries, then fail. `evaluate` swallows its own errors, so a
            // long retry budget only delays the enforcement path that called it.
            maxRetriesPerRequest: 2,
          }),
          new Logger('LimitAlertRedis'),
        ),
      inject: [ConfigService],
    },
    {
      provide: LimitAlertPublisher,
      useFactory: (
        redis: Redis,
        generations: IngestionGenerationStore,
        jetstream: JetStreamPublisher,
      ) => new LimitAlertPublisher(redis, generations, jetstream),
      inject: [LIMIT_ALERT_REDIS, IngestionGenerationStore, JetStreamPublisher],
    },
  ],
  exports: [LimitAlertPublisher],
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
