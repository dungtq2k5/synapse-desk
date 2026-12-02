import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientProxy, ClientsModule } from '@nestjs/microservices';
import { readBuildInfo } from '@synapsedesk/contracts';
import {
  createNatsTransport,
  GrpcHealthService,
  NATS_CLIENT,
  natsProbe,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import { BUILD_INFO, OpsGrpcController } from '@synapsedesk/grpc-proto';
import { FirebaseStorageModule } from '../firebase/firebase-storage.module';
import { FirebaseStorageService } from '../firebase/firebase-storage.service';

/**
 * `grpc.health.v1.Health` and `synapsedesk.ops.OpsService`
 *
 * **No Postgres**: this service has no database at all. Its readiness is NATS —
 * it consumes `storage.object.superseded`, so a broker it cannot reach means
 * deletions silently stop — plus a Firebase credential check that makes no
 * network call.
 *
 * **The NATS client here is a second connection, and that is a deliberate
 * trade.** `main.ts` connects NATS as a microservice CONSUMER, and that
 * connection is owned by the transport rather than exposed through DI, so there
 * is nothing to borrow. One extra long-lived connection per pod buys the ability
 * to notice a broker outage; the rule is that a probe must not
 * dial PER PROBE, and this dials once at boot.
 */
@Module({
  imports: [
    FirebaseStorageModule,
    ClientsModule.registerAsync([
      {
        name: NATS_CLIENT,
        useFactory: (configService: ConfigService) =>
          createNatsTransport(configService),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [OpsGrpcController],
  providers: [
    {
      provide: GrpcHealthService,
      useFactory: (nats: ClientProxy, firebase: FirebaseStorageService) =>
        new GrpcHealthService([
          natsProbe(nats),
          {
            name: 'firebase-credential',
            // Local only — see `isConfigured`. A probe that called GCS would
            // hand Google the power to take this service out of rotation.
            check: () => Promise.resolve(firebase.isConfigured()),
          },
        ]),
      inject: [NATS_CLIENT, FirebaseStorageService],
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
