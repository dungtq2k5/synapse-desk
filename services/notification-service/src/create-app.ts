import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
  NOTIFICATION_PACKAGE_NAME,
  NOTIFICATION_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
import {
  ensureStream,
  JETSTREAM_CONNECTION,
  JETSTREAM_STREAMS,
  PullConsumerRunner,
  streamFor,
  createNatsTransport,
  DRAINING_SERVER_OPTIONS,
  ShutdownCoordinator,
  exitAfterShutdown,
} from '@synapsedesk/nest-common';
import type { NatsConnection } from '@nats-io/transport-node';
import { AppModule } from './app.module';
import { TicketNotificationConsumer } from './modules/in-app/ticket-notification.consumer';
import {
  NotificationsController,
  notificationSubscriptions,
} from './modules/notifications.controller';

/**
 * A HYBRID microservice — gRPC server AND NATS consumer.
 *
 * This service was NATS-only for its whole life: it consumed events and sent
 * mail, and owned nothing anybody could read back. The feed changes that. A
 * personal inbox is a synchronous read on behalf of a user, so the gateway
 * needs a gRPC surface exactly as it has one for ticket-service.
 *
 * **`NestFactory.create`, not `createMicroservice`.** That is not stylistic:
 * `createMicroservice` returns an `INestMicroservice`, which has no
 * `connectMicroservice` at all — one call gets exactly one transport. Attaching
 * a second requires an `INestApplication`, which only `create` returns. This
 * conversion is the reason the bootstrap test asserts the NATS consumers still
 * fire: it is the regression the change actually risks.
 *
 * **`init()`, not `listen()`.** `create` builds an HTTP adapter, but this
 * service serves no HTTP and must not bind a port — `init()` runs the whole
 * lifecycle (so `onApplicationBootstrap`, and therefore the seeder, fires)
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
      package: [NOTIFICATION_PACKAGE_NAME, ...OPS_PACKAGE_NAMES],
      protoPath: [...NOTIFICATION_PROTO_PATHS, ...OPS_PROTO_PATHS],
      url,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
      ...DRAINING_SERVER_OPTIONS,
    },
  });

  const nats = createNatsTransport(configService);

  const natsServer = app.connectMicroservice<MicroserviceOptions>({
    ...nats,
    options: {
      ...nats.options,
      ...DRAINING_SERVER_OPTIONS,
      /**
       * A queue group, so N replicas SHARE the subscription: each message is
       * delivered to exactly one of them. Without it every replica handles
       * every event and the user gets N copies of each email — and, now that
       * this service writes rows, N notifications minus whatever the unique
       * index happens to catch.
       */
      queue: 'notification_service_queue',
    },
  });

  // **Before any microservice starts.** The NOTIFICATIONS stream is this
  // service's to declare, and `ensureStream` refuses a broker whose JetStream
  // store would not survive a restart — a password-reset email that JetStream
  // accepted and then lost is the failure this whole change exists to remove,
  // and booting against an ephemeral store would create it rather than close it.
  const natsConnection = app.get<NatsConnection>(JETSTREAM_CONNECTION);
  const monitorUrl = configService.getOrThrow<string>('NATS_MONITOR_URL');

  await ensureStream(
    natsConnection,
    JETSTREAM_STREAMS.NOTIFICATIONS,
    monitorUrl,
  );
  await ensureStream(natsConnection, JETSTREAM_STREAMS.TICKETS, monitorUrl);
  // Declared by whoever parks into it; `ensureStream` is add-then-update, so
  // both services declaring it is the normal path rather than a conflict.
  await ensureStream(natsConnection, JETSTREAM_STREAMS.DLQ, monitorUrl);

  // One runner per subject, from the same list the bootstrap test asserts
  // against — so a subject that gains a handler but no runner fails a test
  // rather than filling a WorkQueue nobody drains.
  const runners = notificationSubscriptions(
    app.get(NotificationsController),
    app.get(TicketNotificationConsumer),
  ).map(
    ({ subject, handle, concurrency }) =>
      new PullConsumerRunner({
        connection: natsConnection,
        // Derived, not named — see the note in ticket-service's main.ts.
        stream: streamFor(subject),
        // Durable names are per-SUBJECT: one consumer over `notification.>`
        // would make a slow email send hold up an in-app write behind it.
        durable: `notification-service-${subject.replaceAll('.', '-')}`,
        filterSubject: subject,
        handler: handle,
        concurrency,
      }),
  );
  await Promise.all(runners.map((runner) => runner.start()));

  // The shutdown order (`ShutdownCoordinator`): the servers stop accepting
  // after readiness has been red for the grace period, then the consumers
  // stop, before the JetStream drain and the stores.
  const coordinator = app.get(ShutdownCoordinator);
  coordinator.register('accepting', 'grpc server', () =>
    grpc.getTransportServer().close(),
  );
  coordinator.register('accepting', 'nats server', () =>
    natsServer.getTransportServer().close(),
  );
  for (const runner of runners) {
    coordinator.register('work', 'notification consumer', () => runner.stop());
  }

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  await app.init();

  return app;
}
