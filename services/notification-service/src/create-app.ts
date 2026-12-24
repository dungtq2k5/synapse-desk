import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import {
  connectGrpcServer,
  NOTIFICATION_PACKAGE_NAME,
  NOTIFICATION_PROTO_PATHS,
} from '@synapsedesk/grpc-proto';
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
import { TicketNotificationConsumer } from './modules/in-app/ticket-notification.consumer';
import {
  NotificationsController,
  notificationSubscriptions,
} from './modules/notifications.controller';

/**
 * The gRPC server and NATS consumers, built and started: what `main.ts` runs and the
 * lifecycle rows close.
 */
export async function createApp(): Promise<INestApplication> {
  // An application, not `createMicroservice`: that takes one transport, and
  // closes its port before any lifecycle hook, so readiness couldn't turn red
  // first.
  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  connectGrpcServer(app, NOTIFICATION_PACKAGE_NAME, NOTIFICATION_PROTO_PATHS);
  // A queue group: replicas share the subscription, or each would handle every
  // event and the user would get N copies of each email.
  connectNatsServer(app, 'notification_service_queue');

  // Both are consumed here, and the DLQ takes what the consumers give up on.
  await declareStreams(
    app,
    JETSTREAM_STREAMS.NOTIFICATIONS,
    JETSTREAM_STREAMS.TICKETS,
    JETSTREAM_STREAMS.DLQ,
  );

  // One runner per subject, from the same list the bootstrap test asserts
  // against — so a subject that gains a handler but no runner fails a test
  // rather than filling a WorkQueue nobody drains.
  const connection = app.get<NatsConnection>(JETSTREAM_CONNECTION);
  const runners = notificationSubscriptions(
    app.get(NotificationsController),
    app.get(TicketNotificationConsumer),
  ).map(
    ({ subject, handle, concurrency }) =>
      new PullConsumerRunner({
        connection,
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

  const coordinator = app.get(ShutdownCoordinator);
  for (const runner of runners) {
    coordinator.register('work', 'notification consumer', () => runner.stop());
  }

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  await app.startAllMicroservices();
  // Not `listen()`: the service answers no HTTP, and `init()` runs the whole
  // lifecycle while leaving the HTTP adapter unbound.
  await app.init();

  return app;
}
