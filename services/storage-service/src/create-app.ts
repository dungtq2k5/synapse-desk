import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
  STORAGE_PACKAGE_NAME,
  STORAGE_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import {
  createNatsTransport,
  draining,
  DRAINING_SERVER_OPTIONS,
  ShutdownCoordinator,
  exitAfterShutdown,
} from '@synapsedesk/nest-common';
import { AppModule } from './app.module';

/**
 * A hybrid, same shape as ticket-service: a gRPC server for the owning
 * services, and a NATS consumer for `storage.object.superseded`.
 *
 * `NestFactory.create` + `init()` for the same two reasons: `createMicroservice`
 * returns an `INestMicroservice` with no `connectMicroservice`, so one call gets
 * one transport; and this service serves no HTTP, so `listen()` would bind a
 * port nothing answers on.
 */
export async function createApp(): Promise<INestApplication> {
  const url = `${process.env.GRPC_HOST}:${process.env.GRPC_PORT}`;

  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  const configService = app.get(ConfigService);

  const grpc = app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      // Domain package PLUS the ops packages. Probes and
      // `/version` ride the port this service already listens on: no HTTP
      // listener, no second port, and the kubelet speaks `grpc.health.v1`
      // natively.
      package: [STORAGE_PACKAGE_NAME, ...OPS_PACKAGE_NAMES],
      protoPath: [...STORAGE_PROTO_PATHS, ...OPS_PROTO_PATHS],
      url,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
      ...DRAINING_SERVER_OPTIONS,
    },
  });

  const natsServer = app.connectMicroservice<MicroserviceOptions>(
    draining(createNatsTransport(configService)),
  );

  // The shutdown order (`ShutdownCoordinator`): the servers stop accepting
  // after readiness has been red for the grace period.
  const coordinator = app.get(ShutdownCoordinator);
  coordinator.register('accepting', 'grpc server', () =>
    grpc.getTransportServer().close(),
  );
  coordinator.register('accepting', 'nats server', () =>
    natsServer.getTransportServer().close(),
  );

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  await app.init();

  return app;
}
