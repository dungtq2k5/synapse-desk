import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import {
  connectGrpcServer,
  TICKET_PACKAGE_NAME,
  TICKET_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import { AUDIT_PATTERNS, RecordAuditCommand } from '@synapsedesk/contracts';
import {
  connectNatsServer,
  declareStreams,
  exitAfterShutdown,
  JETSTREAM_CONNECTION,
  JETSTREAM_STREAMS,
  PullConsumerRunner,
  ShutdownCoordinator,
  streamFor,
} from '@synapsedesk/nest-common';
import type { NatsConnection } from '@nats-io/transport-node';
import { AppModule } from './app.module';
import { AuditConsumer } from './modules/audit/audit.consumer';

/**
 * The gRPC server and NATS consumer, built and started: what `main.ts` runs and the
 * lifecycle rows close.
 */
export async function createApp(): Promise<INestApplication> {
  // An application, not `createMicroservice`: that takes one transport, and
  // closes its port before any lifecycle hook, so readiness couldn't turn red
  // first.
  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  connectGrpcServer(app, TICKET_PACKAGE_NAME, TICKET_PROTO_PATHS);
  connectNatsServer(app);

  // AUDIT is consumed here, TICKETS published, and the DLQ takes what the
  // consumer gives up on.
  await declareStreams(
    app,
    JETSTREAM_STREAMS.AUDIT,
    JETSTREAM_STREAMS.TICKETS,
    JETSTREAM_STREAMS.DLQ,
  );

  const auditRunner = new PullConsumerRunner<RecordAuditCommand>({
    connection: app.get<NatsConnection>(JETSTREAM_CONNECTION),
    // Derived from the subject: `streamFor` throws at boot if no stream
    // captures it.
    stream: streamFor(AUDIT_PATTERNS.record),
    // Stable across restarts, so a redeploy resumes rather than replays.
    durable: 'ticket-service-audit-writer',
    filterSubject: AUDIT_PATTERNS.record,
    handler: (command) => app.get(AuditConsumer).record(command),
  });
  await auditRunner.start();
  app
    .get(ShutdownCoordinator)
    .register('work', 'audit consumer', () => auditRunner.stop());

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  // Not `listen()`: the service answers no HTTP, and `init()` runs the whole
  // lifecycle while leaving the HTTP adapter unbound.
  await app.init();

  return app;
}
