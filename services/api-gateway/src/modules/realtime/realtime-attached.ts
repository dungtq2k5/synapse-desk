import { Logger, type INestApplication } from '@nestjs/common';
import { RealtimeGateway } from './realtime.gateway';

/** The line logged when the realtime server is missing, and the error thrown. */
export const REALTIME_NOT_ATTACHED =
  'The realtime server is not attached: no WebSocket client can connect, so the gateway refuses to start';

/**
 * Refuses to go on when the realtime gateway has no server.
 *
 * Nest leaves `@WebSocketServer()` unset when its socket module didn't load
 * (a `@nestjs/websockets`/`@nestjs/core` load-order cycle did that once), and
 * the app otherwise boots and serves HTTP while every socket upgrade fails.
 * Called once the app is listening; the bootstrap's catch then exits.
 *
 * @example await app.listen(port); assertRealtimeAttached(app);
 */
export function assertRealtimeAttached(app: INestApplication): void {
  if (app.get(RealtimeGateway).server) return;

  new Logger('RealtimeGateway').error(REALTIME_NOT_ATTACHED);
  throw new Error(REALTIME_NOT_ATTACHED);
}
