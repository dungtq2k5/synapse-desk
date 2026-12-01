import type { INestApplication } from '@nestjs/common';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';
import {
  expectShutdownOrder,
  freePort,
  readinessOf,
} from '@synapsedesk/testing/shutdown';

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
    // The offline embedding client: `.env.test` carries no Gemini key, and
    // ConfigModule reads the environment when the module is first imported,
    // which is why `createApp` is imported only after this.
    process.env.INGESTION_OFFLINE_MODEL = 'true';
    const { createApp } = await import('../src/create-app');
    app = await createApp();
    // On the coordinator itself: ConfigModule read SHUTDOWN_GRACE_MS once,
    // when the module was first imported.
    app.get(ShutdownCoordinator).graceMs = graceMs;
    return app;
  };

  afterEach(async () => {
    await app?.close();
    app = undefined;
    process.env.GRPC_PORT = savedPort;
  });

  it('**closes in the stated order**', async () => {
    const coordinator = (await started()).get(ShutdownCoordinator);

    await app!.close();

    expectShutdownOrder(coordinator.completed, [
      'readiness:readiness red',
      'accepting:grpc server',
      'accepting:nats server',
      'messaging:jetstream drain',
      'database:prisma',
      'stores:quota redis',
      'stores:limit-alert redis',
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
