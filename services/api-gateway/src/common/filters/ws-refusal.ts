import type { Logger } from '@nestjs/common';
import { WsException } from '@nestjs/websockets';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import type { ErrorResponse } from '../interfaces/http-response.interface';
import { clientSafeError } from './client-safe-message';

/**
 * The error envelope a socket refusal carries, as an ack or an `exception`
 * frame: the same `ErrorResponse` and the same mapping HTTP uses.
 *
 * - A `WsException` is the gateway refusing the frame's contents: 400, in its
 *   own words.
 * - Anything else goes through `clientSafeError`, so a peer's gRPC error gets
 *   the status HTTP gives it (404, 409, 503, …) and text a client may read,
 *   and an `HttpException` keeps its status and `details`.
 *
 * @example wsRefusal(grpcNotFound, { path: '/ws', isProduction, logger, context: 'message:send' }) // { success: false, statusCode: 404, … }
 */
export function wsRefusal(
  error: unknown,
  options: {
    path: string;
    isProduction: boolean;
    logger?: Logger;
    context: string;
  },
): ErrorResponse {
  const { path, ...safe } = options;
  const refusal =
    error instanceof WsException
      ? { statusCode: 400, message: formatErrorMsg(error.getError()) }
      : clientSafeError(error, safe);

  return {
    success: false,
    statusCode: refusal.statusCode,
    path,
    timestamp: new Date().toISOString(),
    error: refusal.message,
    ...('details' in refusal && refusal.details
      ? { details: refusal.details }
      : {}),
  };
}
