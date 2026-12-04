import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { VersionController } from './version.controller';
import { VersionResolver } from './version.resolver';
import { ServiceRegistry } from './service-registry.service';
import { RedisHealthService } from './redis-health.service';
import { DrainState } from './drain-state.service';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';
import { RedisModule } from '../../common/redis/redis.module';

@Module({
  imports: [RedisModule],
  controllers: [HealthController, VersionController],
  // `RedisHealthService` owns its own connection rather than reusing the
  // throttler's or the adapter's — see the class note. A shared client queues
  // commands while disconnected, which turns the one probe that must fail fast
  // into the one that hangs.
  providers: [VersionResolver, ServiceRegistry, RedisHealthService, DrainState],
})
export class HealthModule {
  /**
   * Readiness goes red first (`ShutdownCoordinator`), and stays red through the
   * grace period while the listener still answers: `/health/ready` is 503
   * before the port closes, so the load balancer stops sending first.
   */
  constructor(drain: DrainState, coordinator: ShutdownCoordinator) {
    coordinator.register('readiness', 'readiness red', () =>
      drain.startDraining(),
    );
  }
}
