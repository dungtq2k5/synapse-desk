import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy } from '@nestjs/microservices';
import { readBuildInfo } from '@synapsedesk/contracts';
import {
  GrpcHealthService,
  NATS_CLIENT,
  natsProbe,
  postgresProbe,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import { BUILD_INFO, OpsGrpcController } from '@synapsedesk/grpc-proto';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';

/**
 * `grpc.health.v1.Health` and `synapsedesk.ops.OpsService`
 *
 * **Postgres and NATS**, because this service is a NATS consumer with a feed
 * table and nothing else. Notably NOT the email or SMS provider: those
 * are outbound integrations whose failure means a retry, not an inability to
 * accept work. Putting a third party in a readiness probe hands them the power
 * to take this service out of rotation.
 */
@Module({
  imports: [PrismaModule],
  controllers: [OpsGrpcController],
  providers: [
    {
      provide: GrpcHealthService,
      useFactory: (prisma: PrismaService, nats: ClientProxy) =>
        new GrpcHealthService([
          postgresProbe(prisma.unscoped('schema')),
          natsProbe(nats),
        ]),
      inject: [PrismaService, NATS_CLIENT],
    },
    {
      provide: BUILD_INFO,
      useFactory: (configService: ConfigService) =>
        readBuildInfo(configService),
      inject: [ConfigService],
    },
  ],
})
export class OpsModule {
  /**
   * Readiness goes red first (`ShutdownCoordinator`), and stays red through the
   * grace period while the port still answers: the probe sees NOT_SERVING and
   * the load balancer stops sending before the servers stop accepting.
   */
  constructor(health: GrpcHealthService, coordinator: ShutdownCoordinator) {
    coordinator.register('readiness', 'readiness red', () =>
      health.startDraining(),
    );
  }
}
