import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import {
  connectGrpcServer,
  INGESTION_PACKAGE_NAME,
  INGESTION_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import {
  connectNatsServer,
  declareStreams,
  exitAfterShutdown,
  JETSTREAM_STREAMS,
} from '@synapsedesk/nest-common';
import { AppModule } from './app.module';

/**
 * The gRPC server and NATS consumer, built and started: what `main.ts` runs and the
 * lifecycle rows close.
 */
export async function createApp(): Promise<INestApplication> {
  // An application, not `createMicroservice`: that takes one transport, and
  // closes its port before any lifecycle hook, so readiness couldn't turn red
  // first.
  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  connectGrpcServer(app, INGESTION_PACKAGE_NAME, INGESTION_PROTO_PATHS);
  connectNatsServer(app);

  // The audit acts and the quota alert this service publishes.
  await declareStreams(
    app,
    JETSTREAM_STREAMS.AUDIT,
    JETSTREAM_STREAMS.NOTIFICATIONS,
  );

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  // Not `listen()`: the service answers no HTTP, and `init()` runs the whole
  // lifecycle while leaving the HTTP adapter unbound.
  await app.init();

  return app;
}
