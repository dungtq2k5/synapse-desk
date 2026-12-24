import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
  TICKET_PACKAGE_NAME,
  TICKET_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import { AUDIT_PATTERNS, RecordAuditCommand } from '@synapsedesk/contracts';
import {
  ensureStream,
  JETSTREAM_CONNECTION,
  PullConsumerRunner,
  streamFor,
  JETSTREAM_STREAMS,
  createNatsTransport,
  draining,
  DRAINING_SERVER_OPTIONS,
  ShutdownCoordinator,
  exitAfterShutdown,
} from '@synapsedesk/nest-common';
import type { NatsConnection } from '@nats-io/transport-node';
import { AppModule } from './app.module';
import { AuditConsumer } from './modules/audit/audit.consumer';

/**
 * A HYBRID microservice — gRPC server AND NATS consumer in one process.
 *
 * It serves TicketService/MessageService/etc. to the gateway over gRPC while
 * consuming `audit.record` and publishing `ticket.*` domain events.
 *
 * **`NestFactory.create`, not `createMicroservice`.** The latter returns an
 * `INestMicroservice`, which has no `connectMicroservice` at all — one call
 * gets one transport. Attaching a second requires an `INestApplication`.
 *
 * **`init()`, not `listen()`.** `create` builds an HTTP adapter, but this
 * service serves no HTTP and must not bind a port. `init()` runs the whole
 * lifecycle — so `onApplicationBootstrap`, and therefore the seeder, fires —
 * while leaving the adapter unbound.
 *
 * Two separate `createMicroservice` processes would mean two DI containers and
 * two Prisma pools for one logical service.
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
      package: [TICKET_PACKAGE_NAME, ...OPS_PACKAGE_NAMES],
      protoPath: [...TICKET_PROTO_PATHS, ...OPS_PROTO_PATHS],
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

  // **Before any microservice starts.** The AUDIT stream is this service's to
  // declare, and `ensureStream` refuses a broker whose JetStream store would
  // not survive a restart — which is the one failure a durable subject must
  // never boot into, because the publisher is told it succeeded.
  const natsConnection = app.get<NatsConnection>(JETSTREAM_CONNECTION);
  const monitorUrl = configService.getOrThrow<string>('NATS_MONITOR_URL');

  await ensureStream(natsConnection, JETSTREAM_STREAMS.AUDIT, monitorUrl);
  // TICKETS too: this service publishes onto it, and may boot first.
  await ensureStream(natsConnection, JETSTREAM_STREAMS.TICKETS, monitorUrl);
  // The DLQ is declared by whoever parks messages into it. Both services do,
  // and `ensureStream` is add-then-update, so declaring it twice is the normal
  // path rather than a conflict.
  await ensureStream(natsConnection, JETSTREAM_STREAMS.DLQ, monitorUrl);

  // The durable name is stable across restarts — that is what makes the
  // consumer durable, and what lets a redeploy resume rather than replay.
  const auditRunner = new PullConsumerRunner<RecordAuditCommand>({
    connection: natsConnection,
    // Derived from the subject rather than named here: the stream's `subjects`,
    // `DURABLE_SUBJECTS` and this line were three statements of one fact, and
    // `streamFor` throws at boot if they disagree.
    stream: streamFor(AUDIT_PATTERNS.record),
    durable: 'ticket-service-audit-writer',
    filterSubject: AUDIT_PATTERNS.record,
    handler: (command) => app.get(AuditConsumer).record(command),
  });
  await auditRunner.start();

  // The shutdown order (`ShutdownCoordinator`): the servers stop accepting
  // after readiness has been red for the grace period, then the consumer
  // stops, before the JetStream drain and the stores.
  const coordinator = app.get(ShutdownCoordinator);
  coordinator.register('accepting', 'grpc server', () =>
    grpc.getTransportServer().close(),
  );
  coordinator.register('accepting', 'nats server', () =>
    natsServer.getTransportServer().close(),
  );
  coordinator.register('work', 'audit consumer', () => auditRunner.stop());

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  await app.init();

  return app;
}
