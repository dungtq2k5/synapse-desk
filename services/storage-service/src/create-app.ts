import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import {
  connectGrpcServer,
  STORAGE_PACKAGE_NAME,
  STORAGE_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import { connectNatsServer, exitAfterShutdown } from '@synapsedesk/nest-common';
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

  connectGrpcServer(app, STORAGE_PACKAGE_NAME, STORAGE_PROTO_PATHS);
  connectNatsServer(app);

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  // Not `listen()`: the service answers no HTTP, and `init()` runs the whole
  // lifecycle while leaving the HTTP adapter unbound.
  await app.init();

  return app;
}
