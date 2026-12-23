import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DRAINING_SERVER_OPTIONS,
  ensureStream,
  JETSTREAM_CONNECTION,
  JETSTREAM_STREAMS,
  ShutdownCoordinator,
  exitAfterShutdown,
} from '@synapsedesk/nest-common';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  AUTH_PACKAGE_NAME,
  AUTH_PROTO_PATHS,
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import type { NatsConnection } from '@nats-io/transport-node';
import { AppModule } from './app.module';

/**
 * The gRPC server, built and started: what `main.ts` runs and the lifecycle
 * rows close.
 *
 * **A hybrid app (`NestFactory.create` + a connected gRPC server), not
 * `createMicroservice`.** A standalone microservice closes its port before any
 * lifecycle hook runs, so readiness could never turn red first; connected to
 * an application, the server is closed by the shutdown order
 * (`ShutdownCoordinator`). **`init()`, not `listen()`**: the HTTP adapter
 * `create` builds stays unbound.
 */
export async function createApp(): Promise<INestApplication> {
  const url = `${process.env.GRPC_HOST}:${process.env.GRPC_PORT}`;

  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  const grpc = app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      // The domain package PLUS the ops packages. Both fields
      // take arrays, so probes and `/version` ride the port this service
      // already listens on: no HTTP listener, no second port, and the kubelet
      // speaks `grpc.health.v1` natively.
      package: [AUTH_PACKAGE_NAME, ...OPS_PACKAGE_NAMES],
      protoPath: [...AUTH_PROTO_PATHS, ...OPS_PROTO_PATHS],
      url,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
      ...DRAINING_SERVER_OPTIONS,
    },
  });

  // **A PUBLISHER declares the streams it publishes to, not just the consumer.**
  // A publish to a subject no stream captures fails, so if this service booted
  // before the one that owns the stream, every audit act in that window would
  // be logged as a failure and lost — the exact hole ADR 0041 exists to close.
  // `ensureStream` is idempotent, so both ends declaring is cheaper than a boot
  // ordering nothing enforces.
  const natsConnection = app.get<NatsConnection>(JETSTREAM_CONNECTION);
  const monitorUrl = app
    .get<ConfigService>(ConfigService)
    .getOrThrow<string>('NATS_MONITOR_URL');

  await ensureStream(natsConnection, JETSTREAM_STREAMS.AUDIT, monitorUrl);

  // NOTIFICATIONS too: transactional mail is published from here.
  await ensureStream(
    natsConnection,
    JETSTREAM_STREAMS.NOTIFICATIONS,
    monitorUrl,
  );

  // The shutdown order (`ShutdownCoordinator`): the server stops accepting
  // after readiness has been red for the grace period.
  app
    .get(ShutdownCoordinator)
    .register('accepting', 'grpc server', () =>
      grpc.getTransportServer().close(),
    );

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  await app.init();

  return app;
}
