import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { MicroserviceOptions } from '@nestjs/microservices';
import type { Server } from 'node:http';
import {
  createNatsTransport,
  draining,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';

/**
 * Connects the NATS event relay, and puts the gateway's listeners in the
 * shutdown order (`ShutdownCoordinator`): after the socket server (which the
 * adapter registers, and which closes the HTTP listener it is attached to),
 * the HTTP listener if it's still open, then the relay. In-flight requests
 * and handlers finish.
 *
 * One function for `main.ts` and the realtime fixtures, so a test closes the
 * servers production runs.
 *
 * @example connectGatewayServers(app, configService); await app.startAllMicroservices();
 */
export function connectGatewayServers(
  app: INestApplication,
  configService: ConfigService,
): void {
  const relay = app.connectMicroservice<MicroserviceOptions>(
    draining(createNatsTransport(configService)),
  );
  const coordinator = app.get(ShutdownCoordinator);
  coordinator.register('accepting', 'http server', () =>
    closeHttpServer(app.getHttpServer() as Server),
  );
  coordinator.register('accepting', 'event relay', () =>
    relay.getTransportServer().close(),
  );
}

/** Stops the listener, letting a request in flight finish; nothing if closed. */
function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();

  return new Promise((resolve) => server.close(() => resolve()));
}
