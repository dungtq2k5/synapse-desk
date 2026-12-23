import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
  INGESTION_PACKAGE_NAME,
  INGESTION_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import {
  createNatsTransport,
  ensureStream,
  JETSTREAM_CONNECTION,
  JETSTREAM_STREAMS,
  draining,
  DRAINING_SERVER_OPTIONS,
  ShutdownCoordinator,
  exitAfterShutdown,
} from '@synapsedesk/nest-common';
import type { NatsConnection } from '@nats-io/transport-node';
import { AppModule } from './app.module';

/**
 * A HYBRID microservice — gRPC server AND NATS consumer in one process.
 *
 * It serves DocumentService to the gateway over gRPC while publishing
 * `document.*` events for the ingestion worker.
 *
 * **`NestFactory.create`, not `createMicroservice`.** The latter returns an
 * `INestMicroservice`, which has no `connectMicroservice` at all — one call
 * gets one transport. Attaching a second requires an `INestApplication`.
 *
 * **`init()`, not `listen()`.** `create` builds an HTTP adapter, but this
 * service serves no HTTP and must not bind a port. `init()` runs the whole
 * lifecycle — so `onApplicationBootstrap`, and therefore the seeder, fires —
 * while leaving the adapter unbound.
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
      package: [INGESTION_PACKAGE_NAME, ...OPS_PACKAGE_NAMES],
      protoPath: [...INGESTION_PROTO_PATHS, ...OPS_PROTO_PATHS],
      url,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
      ...DRAINING_SERVER_OPTIONS,
    },
  });

  // The same transport factory auth-service uses for its NATS CLIENT. The
  // options are identical regardless of direction, which is why one helper
  // serves both — a second copy for the server side would be the same shape
  // with a different name.
  const natsServer = app.connectMicroservice<MicroserviceOptions>(
    draining(createNatsTransport(configService)),
  );

  // **A PUBLISHER declares the streams it publishes to, not just the consumer.**
  // A publish to a subject no stream captures fails with a 503, so if this
  // service booted before the one that owns the stream, every audit act in that
  // window would be logged as a failure and lost — the exact hole ADR 0041
  // exists to close. `ensureStream` is idempotent, so both ends declaring is
  // cheaper than a boot ordering nothing enforces.
  const natsConnection = app.get<NatsConnection>(JETSTREAM_CONNECTION);
  const monitorUrl = configService.getOrThrow<string>('NATS_MONITOR_URL');

  await ensureStream(natsConnection, JETSTREAM_STREAMS.AUDIT, monitorUrl);

  // NOTIFICATIONS too: the quota alert publishes onto it.
  await ensureStream(
    natsConnection,
    JETSTREAM_STREAMS.NOTIFICATIONS,
    monitorUrl,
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
