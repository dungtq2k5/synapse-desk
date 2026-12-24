import type { INestApplication } from '@nestjs/common';
import {
  connectJetStream,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import {
  expectShutdownOrder,
  freePort,
  readinessOf,
} from '@synapsedesk/testing/shutdown';
import { createApp } from '../src/create-app';
import { jetstreamManager } from '@nats-io/jetstream';

/**
 * The shutdown order, through the real `app.close()` of the app `main.ts`
 * runs (`createApp`): readiness red, the grace period, the servers stop
 * accepting, the work stops, then the stores (gap 78).
 */
describe('the shutdown order (e2e)', () => {
  const savedPort = process.env.GRPC_PORT;
  let app: INestApplication | undefined;

  const address = () => `127.0.0.1:${process.env.GRPC_PORT}`;
  const started = async (graceMs = 0) => {
    process.env.GRPC_PORT = String(await freePort());
    app = await createApp();
    // On the coordinator itself: ConfigModule read SHUTDOWN_GRACE_MS once,
    // when the module was first imported.
    app.get(ShutdownCoordinator).graceMs = graceMs;
    return app;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
    // The durables `createApp` declared (the notification consumers) outlive the app on the
    // test broker, and a WorkQueue allows one consumer per subject: left
    // there, they block the suites that declare their own.
    const connection = await connectJetStream(process.env.NATS_URL!);
    const manager = await jetstreamManager(connection);
    for (const stream of ['NOTIFICATIONS', 'TICKETS']) {
      for await (const { name } of manager.consumers.list(stream)) {
        if (name.startsWith('notification-service-')) {
          await manager.consumers.delete(stream, name);
        }
      }
    }
    await connection.drain();
    process.env.GRPC_PORT = savedPort;
  });

  it('**closes in the stated order**', async () => {
    const coordinator = (await started()).get(ShutdownCoordinator);

    await app!.close();

    expectShutdownOrder(coordinator.completed, [
      'readiness:readiness red',
      'accepting:grpc server',
      'accepting:nats server',
      'work:notification consumer',
      'messaging:jetstream drain',
      'database:prisma',
    ]);
    // Every BullMQ worker is closed with the work, found without a list.
    expect(
      coordinator.completed.some((step) => step.startsWith('work:bullmq')),
    ).toBe(true);
  });

  it('**readiness is NOT_SERVING through the grace period, before the port closes**', async () => {
    await started(800);
    expect(await readinessOf(address())).toBe('SERVING');

    const closing = app!.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Still listening, and saying not ready: the load balancer stops sending.
    expect(await readinessOf(address())).toBe('NOT_SERVING');
    await closing;

    await expect(readinessOf(address(), 1_000)).rejects.toThrow();
  });
});
