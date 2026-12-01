import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseWsExceptionFilter } from '@nestjs/websockets';
import { Socket } from 'socket.io';
import { wsRefusal } from './ws-refusal';

/**
 * The terminal error handler for every gateway, mirroring
 * `AllHttpExceptionFilter` on the HTTP side.
 *
 * Two things it buys:
 *
 *   1. **One error shape across transports.** The frame carries the same
 *      `ErrorResponse` a REST call would, so a client has one parser and one
 *      `success` field to branch on rather than two.
 *   2. **The socket survives.** Nest's default behaviour for an unhandled
 *      gateway error is to emit a bare `exception` and, for a non-WsException,
 *      let it propagate — which in practice tears down a connection because one
 *      message had a bad id. Emitting and returning keeps the session alive,
 *      which is what a user with a half-typed reply expects.
 */
@Catch()
export class AllWsExceptionsFilter extends BaseWsExceptionFilter {
  private readonly logger = new Logger(AllWsExceptionsFilter.name);

  override catch(exception: unknown, host: ArgumentsHost): void {
    const client = host.switchToWs().getClient<Socket>();

    // The same envelope and mapping as an ack's refusal (`wsRefusal`).
    // `NODE_ENV` is read here rather than injected because this filter is
    // built with `new` inside `SecureGateway`, which reads `CORS` the same way.
    client.emit(
      'exception',
      wsRefusal(exception, {
        // The namespace the client connected on — the nearest equivalent to a
        // request path, and the only routing information a frame carries.
        path: client.nsp?.name ?? '/',
        isProduction: process.env.NODE_ENV === 'production',
        logger: this.logger,
        context: 'a real-time handler',
      }),
    );
  }
}
