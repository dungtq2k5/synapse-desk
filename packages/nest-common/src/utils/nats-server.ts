import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { MicroserviceOptions } from '@nestjs/microservices';
import { createNatsTransport } from '../configs/nats.config';
import {
  draining,
  ShutdownCoordinator,
} from '../shutdown/shutdown.coordinator';

/**
 * Connects a service's core NATS consumer. The shutdown order
 * (`ShutdownCoordinator`) closes it once readiness has been red for the grace
 * period, its running handlers finished first.
 *
 * @param queue the queue group replicas share a subject through; without one,
 *   every replica handles every message.
 * @example connectNatsServer(app, 'notification_service_queue');
 */
export function connectNatsServer(app: INestApplication, queue?: string): void {
  const nats = createNatsTransport(app.get(ConfigService));
  const server = app.connectMicroservice<MicroserviceOptions>(
    draining({
      ...nats,
      options: { ...nats.options, ...(queue !== undefined && { queue }) },
    }),
  );

  app
    .get(ShutdownCoordinator)
    .register('accepting', 'nats server', () =>
      server.getTransportServer().close(),
    );
}
